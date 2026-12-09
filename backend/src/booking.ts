import {NotificationService, bestEffortNotification} from './notifications';
import {assertAdvanceBooking} from './advance-booking';
import {ValidatedBody,ValidatedQuery} from './validation';
import {Controller,Get,Post,Patch,Delete,Param,Req,Res,Headers,UseGuards,BadRequestException,NotFoundException,InternalServerErrorException,Inject,Optional} from '@nestjs/common';
import type {Request,Response} from 'express';
import {ApiBearerAuth} from '@nestjs/swagger';
import {Throttle} from '@nestjs/throttler';
import {IsIn,IsString,MaxLength,ValidateIf,IsInt,Min,Max} from 'class-validator';
import {Type} from 'class-transformer';
import Stripe from 'stripe';
import {createHash} from 'node:crypto';
import {Db,AuthGuard,Roles,parsePagination} from './core';
import {BookingDto,BookingUpdateDto} from './dto';
import {audit} from './admin';
import {frontendOrigins} from './origins';
import {CURRENCY,PLAN_CATALOG,publicCatalog,resolveBookingTotal,UnknownAddOnError,type PlanId} from './pricing-catalog';
import {PaymentClient} from './payments';
import {stripeWebhookSecret} from './stripe-mode';
import {BillingWebhookService} from './billing';
import {enqueueFinanceNotification, MailService, OutboxService} from './mail';


async function sendBookingEmail(subject: string, item: {customerName:string;customerEmail:string;customerPhone?:string|null;serviceName:string;bookingDate?:string|null;bookingTime?:string|null;guests?:number|null;totalPrice:number;notes?:string|null}): Promise<string> {
 if (!(process.env.SMTP_HOST && process.env.INQUIRY_TO && process.env.SMTP_FROM)) return 'NOT_CONFIGURED';
 try {
  /* Branded team copy; Reply goes to the customer. */
  await new MailService().deliver({to:process.env.INQUIRY_TO,replyTo:item.customerEmail,audience:'staff',subject,text:'A booking was confirmed.\n\nCustomer: '+item.customerName+'\nEmail: '+item.customerEmail+(item.customerPhone?'\nPhone: '+item.customerPhone:'')+'\nService: '+item.serviceName+'\nDate: '+(item.bookingDate||'To be arranged')+(item.bookingTime?' '+item.bookingTime:'')+'\nGuests: '+(item.guests||1)+'\nTotal: $'+item.totalPrice.toFixed(2)+'\n\nNotes:\n'+(item.notes||'None')});
  return 'SENT';
 } catch (err: any) {
  console.error('[smtp] sendBookingEmail failed:', err?.message || err);
  return 'FAILED';
 }
}

class BookingListDto {
 @ValidateIf((_object,value)=>value!==undefined) @Type(()=>Number) @IsInt() @Min(1) @Max(1000000) page:number=1;
 @ValidateIf((_object,value)=>value!==undefined) @Type(()=>Number) @IsInt() @Min(1) @Max(100) limit:number=50;
 @ValidateIf((_object,value)=>value!==undefined) @IsString() @MaxLength(200) search?:string;
 @ValidateIf((_object,value)=>value!==undefined) @IsIn(['PENDING','CONFIRMED','CANCELLED','COMPLETED','REFUNDED']) status?:string;
}

@Controller('public')
export class PublicBookingController {
 constructor(@Inject(Db) private db:Db){}
 @Get('booking-catalog') @Throttle({default:{limit:2000,ttl:60000}})
 catalog(){return publicCatalog();}
 // Booking IDs are random UUIDs, not sequential or guessable; this intentionally
 // returns only the minimal safe subset needed to render a "thank you" page,
 // never email/phone/notes, so a leaked single ID cannot expose customer PII.
 @Get('bookings/:id/confirmation') @Throttle({default:{limit:120,ttl:60000}})
 async confirmation(@Param('id') id:string){
  const item=await this.db.booking.findUnique({where:{id}});
  if(!item)throw new NotFoundException();
  return {id:item.id,status:item.status,serviceName:item.serviceName,bookingDate:item.bookingDate,bookingTime:item.bookingTime,totalPrice:item.totalPrice,currency:CURRENCY};
 }
}

@Controller()
export class BookingController {
 constructor(@Inject(Db) private db:Db,@Inject(PaymentClient) private payments:PaymentClient=new PaymentClient(),@Optional() @Inject(OutboxService) private outbox?:OutboxService,@Optional() @Inject(NotificationService) private notifications?:NotificationService){}

 @Post('bookings') @Throttle({default:{limit:3,ttl:60000}})
 async create(@ValidatedBody(BookingDto) dto:BookingDto){
  if(dto.website)throw new BadRequestException('Invalid submission');
  const {website,couponCode,addOns,planId,...data}=dto;
  /* Same full-day notice as catalog checkout for studios, events, workshops and webinars. */
  const legacyService=/podcast/i.test(dto.serviceType)?'podcast-studio':/photo|content.?studio/i.test(dto.serviceType)?'photo-studio':/event/i.test(dto.serviceType)?'events':/workshop/i.test(dto.serviceType)?'workshops':/webinar/i.test(dto.serviceType)?'webinars':/meeting|conference|board/i.test(dto.serviceType)?'meeting-rooms':null;
  if(dto.bookingDate)assertAdvanceBooking(legacyService,/^\d{4}-\d{2}-\d{2}$/.test(dto.bookingDate)?dto.bookingDate+'T18:00:00Z':dto.bookingDate);

  let resolved;
  try{resolved=resolveBookingTotal(planId,addOns||[]);}
  catch(error){if(error instanceof UnknownAddOnError)throw new BadRequestException('Unknown add-on: '+error.addOnId);throw error;}

  const stripe=this.payments.client();
  let promotionCodeId:string|undefined;
  if(couponCode){
   const promos=await stripe.promotionCodes.list({code:couponCode,active:true,limit:1});
   if(!promos.data.length)throw new BadRequestException('Invalid or expired coupon code');
   promotionCodeId=promos.data[0].id;
  }

  // Create the booking as PENDING before contacting Stripe: if Stripe itself is
  // unreachable we still want a durable record of the attempt to diagnose from
  // admin, and we delete it below if the checkout session cannot be created.
  const item=await this.db.booking.create({data:{...data,addOns:addOns||[],couponCode,status:'PENDING',subtotalPrice:resolved.subtotalCents/100,totalPrice:resolved.totalCents/100,subtotalPriceCents:resolved.subtotalCents,totalPriceCents:resolved.totalCents}});

  const origin=frontendOrigins()[0];
  const plan=PLAN_CATALOG[planId as PlanId];
  const lineItems:Stripe.Checkout.SessionCreateParams.LineItem[]=[
   {quantity:1,price_data:{currency:CURRENCY,unit_amount:plan.amountCents,product_data:{name:plan.name+' Plan',description:data.serviceName.slice(0,300)}}},
   ...resolved.addOns.map(addOn=>({quantity:1,price_data:{currency:CURRENCY,unit_amount:addOn.amountCents,product_data:{name:addOn.name}}} satisfies Stripe.Checkout.SessionCreateParams.LineItem)),
  ];

  let session:Stripe.Checkout.Session;
  try{
   session=await stripe.checkout.sessions.create({
    mode:'payment',
    line_items:lineItems,
    customer_email:data.customerEmail,
    client_reference_id:item.id,
    metadata:{bookingId:item.id},
    payment_intent_data:{metadata:{bookingId:item.id}},
    ...(promotionCodeId?{discounts:[{promotion_code:promotionCodeId}]}:{}),
    success_url:origin+'/booking-confirmation/?booking='+item.id,
    cancel_url:origin+'/?booking_cancelled='+item.id,
   });
  }catch{
   await this.db.booking.delete({where:{id:item.id}}).catch(()=>{});
   throw new BadRequestException('Unable to start checkout. Please try again.');
  }

  await this.db.booking.update({where:{id:item.id},data:{stripeResponse:{checkoutSessionId:session.id,createdAt:new Date().toISOString()}}});
  if(this.outbox) await enqueueFinanceNotification(this.outbox,{event:'booking_created',bookingId:item.id,...(!promotionCodeId?{amount:resolved.totalCents,currency:CURRENCY}:{}),stripeRef:session.id,status:'pending_payment'},'finance:booking-created:'+item.id).catch(()=>console.error('[finance] booking notification could not be queued'));
  return {id:item.id,status:'pending_payment',checkoutUrl:session.url};
 }
}

@Controller('webhooks')
export class StripeWebhookController {
 constructor(@Inject(Db) private db:Db,@Inject(PaymentClient) private payments:PaymentClient=new PaymentClient(),@Inject(BillingWebhookService) private billing?:BillingWebhookService,@Optional() @Inject(OutboxService) private outbox?:OutboxService,@Optional() @Inject(NotificationService) private notifications?:NotificationService){}
 // No AuthGuard/Origin check: this endpoint is called server-to-server by
 // Stripe, authenticated purely by the signed payload below. @Throttle is a
 // high ceiling, not a rate limit on legitimate Stripe delivery.
 @Post('stripe') @Throttle({default:{limit:600,ttl:60000}})
 async handle(@Req() req:Request&{rawBody?:Buffer},@Headers('stripe-signature') signature:string|undefined,@Res() res:Response){
  const secret=stripeWebhookSecret();
  if(!secret||!signature||!req.rawBody)return res.status(400).json({message:'Webhook not configured or signature missing'});
  let event:Stripe.Event;
  try{event=this.payments.client().webhooks.constructEvent(req.rawBody,signature,secret);}
  catch{return res.status(400).json({message:'Invalid signature'});}

  // Billing (orders, subscriptions, invoices) is journaled and processed idempotently
  // by its own service. Legacy booking events keep the original path below.
  if(BillingWebhookService.handles(event)){
   // Never acknowledge a billing event we could not process: Stripe must retry it.
   if(!this.billing)return res.status(503).json({received:false,message:'Billing processor unavailable; retry required'});
   try{const outcome=await this.billing.process(event);return res.status(200).json({received:true,outcome});}
   catch{console.error('[stripe-webhook] billing processing failed; retry required');return res.status(503).json({received:false,message:'Temporary processing failure'});}
  }

  try{
   if(event.type==='checkout.session.completed'||event.type==='checkout.session.async_payment_succeeded'){
    const session=event.data.object as Stripe.Checkout.Session;
    const bookingId=session.metadata?.bookingId||session.client_reference_id;
    if(bookingId&&session.payment_status==='paid'){
     const item=await this.db.booking.findUnique({where:{id:bookingId}});
     // Idempotent: a webhook can be delivered more than once for the same
     // event. Only act, and only send one confirmation email, the first time.
     if(item&&item.status!=='CONFIRMED'){
      const paymentIntentId=typeof session.payment_intent==='string'?session.payment_intent:session.payment_intent?.id;
      const emailStatus=await sendBookingEmail('Booking confirmed: '+item.serviceName,item);
      await this.db.booking.update({where:{id:bookingId},data:{status:'CONFIRMED',stripePaymentIntentId:paymentIntentId,emailStatus,stripeResponse:{...(item.stripeResponse as object||{}),checkoutSessionId:session.id,paymentIntentId,amountTotalCents:session.amount_total,eventId:event.id,confirmedAt:new Date().toISOString()}}});
     }
     if(item && (item.status !== 'CONFIRMED' || (item.stripeResponse as {checkoutSessionId?:string}|null)?.checkoutSessionId === session.id)) await bestEffortNotification(this.notifications?.bookingConfirmed(item));
     // Replayed events retry enqueue with the same key; no card or customer data is copied.
     if(item && this.outbox && (item.status !== 'CONFIRMED' || (item.stripeResponse as {checkoutSessionId?:string}|null)?.checkoutSessionId === session.id)) {
      await enqueueFinanceNotification(this.outbox,{event:'booking_paid',bookingId:item.id,amount:typeof session.amount_total==='number'?session.amount_total:undefined,currency:session.currency||CURRENCY,stripeRef:session.id,status:'paid'},'finance:booking-paid:'+item.id);
     }
    }
   }else if(event.type==='payment_intent.payment_failed' && this.notifications){
    const intent=event.data.object as Stripe.PaymentIntent;
    const notifications=this.notifications;
    await bestEffortNotification((async()=>{
     // Stripe sets these references from server-created Checkout metadata. A decline is
     // recoverable in Checkout; never modify booking/order/payment state here.
     if(intent.metadata.orderId){
      const order=await this.db.order.findUnique({where:{id:intent.metadata.orderId}});
      if(order?.status==='PENDING' && order.customerId===intent.metadata.customerId) await notifications.paymentFailed(order.customerId,'payment-intent-failed:'+intent.id);
     }else if(intent.metadata.bookingId){
      const booking=await this.db.booking.findUnique({where:{id:intent.metadata.bookingId}});
      if(booking?.status==='PENDING') await notifications.paymentFailed(booking.customerId,'payment-intent-failed:'+intent.id);
     }
    })());
   }else if(event.type==='checkout.session.async_payment_failed'){
    const session=event.data.object as Stripe.Checkout.Session;
    const bookingId=session.metadata?.bookingId||session.client_reference_id;
    if(bookingId&&this.notifications){
     const notifications=this.notifications;
     await bestEffortNotification((async()=>{
      const item=await this.db.booking.findUnique({where:{id:bookingId}});
      const intentId=typeof session.payment_intent==='string'?session.payment_intent:session.payment_intent?.id;
      if(item?.status==='PENDING' && (item.stripeResponse as {checkoutSessionId?:string}|null)?.checkoutSessionId===session.id) await notifications.paymentFailed(item.customerId, intentId?'payment-intent-failed:'+intentId:'legacy-booking-payment-failed:'+item.id+':'+session.id);
     })());
    }
   }else if(event.type==='checkout.session.expired'){
    const session=event.data.object as Stripe.Checkout.Session;
    const bookingId=session.metadata?.bookingId||session.client_reference_id;
    if(bookingId){
     const item=await this.db.booking.findUnique({where:{id:bookingId}});
     if(item&&item.status==='PENDING')await this.db.booking.update({where:{id:bookingId},data:{status:'CANCELLED'}});
    }
   }
  }catch{
   // A paid event is not handled until its state is durably saved. Acknowledge
   // transient failures with a retryable response so Stripe can redeliver.
   // Never include payloads, credentials or database errors in this response.
   console.error('[stripe-webhook] processing failed; retry required');
   return res.status(503).json({received:false,message:'Temporary processing failure'});
  }
  return res.status(200).json({received:true});
 }
}

@ApiBearerAuth() @UseGuards(AuthGuard) @Controller('admin/bookings')
export class BookingAdminController {
 constructor(@Inject(Db) private db:Db,@Inject(PaymentClient) private payments:PaymentClient=new PaymentClient(),@Optional() @Inject(OutboxService) private outbox?:OutboxService,@Optional() @Inject(NotificationService) private notifications?:NotificationService){}
 @Get() async list(@ValidatedQuery(BookingListDto) q:BookingListDto){
  const {page,limit,skip,take,search,status}=parsePagination(q,10);
  const where={...(status?{status:status as any}:{}),...(search?{OR:[{customerName:{contains:search,mode:'insensitive' as const}},{customerEmail:{contains:search,mode:'insensitive' as const}},{serviceName:{contains:search,mode:'insensitive' as const}}]}:{})};
  const [items,total]=await Promise.all([this.db.booking.findMany({where,skip,take,orderBy:{createdAt:'desc'}}),this.db.booking.count({where})]);
  return {items,total,page,limit};
 }
 @Get(':id') async detail(@Param('id') id:string){const item=await this.db.booking.findUnique({where:{id}});if(!item)throw new NotFoundException();return item;}
 @Patch(':id') @Roles('ADMIN','EDITOR') async update(@Param('id') id:string,@ValidatedBody(BookingUpdateDto) dto:BookingUpdateDto,@Req() req:any){
  const item=await this.db.booking.findUnique({where:{id}});
  if(!item)throw new NotFoundException();
  let extra:{stripeResponse?:any}={};
  let confirmedRefund:Stripe.Refund|undefined;
  if(dto.status==='REFUNDED'&&item.status!=='REFUNDED'){
   if(!item.stripePaymentIntentId)throw new BadRequestException('No payment on this booking to refund');
   const response=(item.stripeResponse&&typeof item.stripeResponse==='object'&&!Array.isArray(item.stripeResponse)?item.stripeResponse:{}) as Record<string,unknown>;
   // Never automatically retry an uncertain or previously recorded refund: Stripe's
   // idempotency keys can expire, and a timeout does not prove no refund occurred.
   if(response.refundAttempt||response.refundId)throw new BadRequestException('Refund requires manual reconciliation before retry');
   const paymentIntentId=item.stripePaymentIntentId;
   const idempotencyKey='legacy-booking-refund-'+createHash('sha256').update(paymentIntentId).digest('hex');
   const pendingResponse={...response,refundAttempt:{paymentIntentId,startedAt:new Date().toISOString()}};
   // Claim before contacting Stripe. A crash even before the call is deliberately
   // treated as unknown; only manual reconciliation can safely resolve it.
   const claimedAt=new Date(Math.max(Date.now(),item.updatedAt.getTime()+1));
   const claim=await this.db.booking.updateMany({where:{id,status:item.status,updatedAt:item.updatedAt,stripePaymentIntentId:paymentIntentId},data:{stripeResponse:pendingResponse,updatedAt:claimedAt}});
   if(claim.count!==1)throw new BadRequestException('Booking changed; reload before refunding');
   let refund:Stripe.Refund;
   try{refund=await this.payments.client().refunds.create({payment_intent:paymentIntentId},{idempotencyKey});}
   catch{
    if(this.outbox) await enqueueFinanceNotification(this.outbox,{event:'refund_uncertain',bookingId:id,stripeRef:paymentIntentId,status:'unconfirmed'},'finance:booking-refund-uncertain:'+id).catch(()=>undefined);
    throw new BadRequestException('Refund outcome unknown; manual reconciliation required');
   }
   if(refund.status!=='succeeded'){
    if(this.outbox) await enqueueFinanceNotification(this.outbox,{event:'refund_uncertain',bookingId:id,stripeRef:refund.id,status:refund.status||'unknown'},'finance:booking-refund-unconfirmed:'+refund.id).catch(()=>undefined);
    throw new BadRequestException('Refund not confirmed as succeeded; manual reconciliation required');
   }
   confirmedRefund=refund;
   extra={stripeResponse:{...pendingResponse,refundId:refund.id,refundedAt:new Date().toISOString()}};
  }
  const updated=await this.db.booking.update({where:{id},data:{...dto,...extra}});
  await audit(this.db,req,'UPDATE','bookings',id);
  if(updated.status==='CONFIRMED' && dto.status==='CONFIRMED') await bestEffortNotification(this.notifications?.bookingConfirmed(updated));
  if(confirmedRefund && this.outbox){
   // A notification failure must not make a confirmed refund look unsuccessful.
   await enqueueFinanceNotification(this.outbox,{event:'booking_refunded',bookingId:id,amount:confirmedRefund.amount,currency:confirmedRefund.currency,stripeRef:confirmedRefund.id,status:'succeeded'},'finance:booking-refunded:'+confirmedRefund.id).catch(()=>console.error('[finance] booking refund notification could not be queued'));
  }
  return updated;
 }
 @Delete(':id') @Roles('ADMIN') async remove(@Param('id') id:string,@Req() req:any){const item=await this.db.booking.findUnique({where:{id}});if(!item)throw new NotFoundException();await this.db.booking.delete({where:{id}});await audit(this.db,req,'DELETE','bookings',id);return {deleted:true};}
}

