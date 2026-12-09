import {SeoAdminController,PublicSeoController,SeoService} from './seo';
import {N8nEventsController, N8nEventsService} from './n8n-events';
import {CrmWebhookWorker, CrmWebhooksAdminController} from './crm-webhooks';
import {CrmEmailRoutesController} from './crm-email';
import {SiteModeController, stripeMode, stripeSecretKey, stripeWebhookSecret} from './stripe-mode';
import {AccountDeskStartController, DeskStartService} from './desk-start';
import {SystemSettingsController, SystemSettingsService} from './system-settings';
import {WorkspaceSyncService} from './workspace-sync';
import {WorkspaceLiveService} from './workspace-live';
import {WorkspaceCloneController, WorkspaceCloneService} from './workspace-clone';
import {KisiAdminController, KisiService} from './kisi';
import {KisiClient} from './kisi-client';
import {AdminOverviewController} from './admin-overview';
import {AccountCoworkingDaysController, AdminCoworkingDaysController, CoworkingDaysService, PublicCoworkingDaysController} from './coworking-days';
import {ReminderService} from './reminders';
import {NotificationsModule, NotificationDependenciesModule} from './notifications-module';
import {MarketingAdminController,PublicMarketingController,MarketingService} from './marketing';
import {BlogStudioController,PublicJournalController} from './blog-studio';
import {DayBlockAdminController} from './day-block-admin';
import 'reflect-metadata';
import {Module,ValidationPipe} from '@nestjs/common';
import {NestFactory,APP_GUARD} from '@nestjs/core';
import {NestExpressApplication} from '@nestjs/platform-express';
import {ThrottlerModule} from '@nestjs/throttler';
import {WsjThrottlerGuard} from './throttler-guard';
import {createThrottlerStorage} from './throttler-storage';
import {SwaggerModule,DocumentBuilder} from '@nestjs/swagger';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import {frontendOrigins} from './origins';
import {Errors,requestIdMiddleware} from './errors';
import {AuthController} from './auth';
import {PublicController} from './public';
import {UsersController,OperationsController,ContentController} from './admin';
import {MediaController} from './media';
import {R2StorageService} from './storage';
import {BookingController,BookingAdminController,PublicBookingController,StripeWebhookController} from './booking';
import {BillingService,BillingWebhookService,PublicBillingController,RetiredPortalController,PlanAdminController,BillingAdminController} from './billing';
import {CatalogService,PublicCatalogController,CatalogAdminController} from './catalog';
import {AccountAuthController} from './account-auth';
import {CardService,AccountLifecycle} from './account-cards';
import {PlanChangeService} from './account-plans';
import {AccountService,AccountController,AccountAdminController} from './account';
import {GuestOrderCancellationController,UnpaidOrderCancellationService} from './guest-order-cancellation';
@Module({imports:[NotificationDependenciesModule,NotificationsModule,ThrottlerModule.forRoot({throttlers:[{ttl:60000,limit:120}],storage:createThrottlerStorage().storage})],// PublicBookingController's literal 'public/booking-catalog' route must be
   // registered before PublicController's wildcard 'public/:resource', or the
   // wildcard would match first and this route would be unreachable.
   // PublicBillingController's literal 'public/plans' route has the same
   // constraint, and the admin billing routes must precede ContentController's
   // wildcard 'admin/:resource'.
   // PublicCatalogController's 'public/catalog/*' routes would otherwise be
   // matched by PublicController's 'public/:resource/:slug', and
   // CatalogAdminController's 'admin/catalog/*' routes by ContentController's
   // 'admin/:resource/:id', so both are registered ahead of those wildcards.
   // Customer account routes (account/*, admin/accounts/*) are literal prefixes and are
   // registered ahead of the admin/:resource wildcard for the same reason.
   controllers:[SiteModeController,CrmEmailRoutesController,AccountDeskStartController,CrmWebhooksAdminController,SeoAdminController,PublicSeoController,SystemSettingsController,N8nEventsController,WorkspaceCloneController,KisiAdminController,AdminOverviewController,PublicCoworkingDaysController,AccountCoworkingDaysController,AdminCoworkingDaysController,MarketingAdminController,PublicMarketingController,BlogStudioController,PublicJournalController,DayBlockAdminController,GuestOrderCancellationController,AuthController,AccountAuthController,AccountController,AccountAdminController,PublicBookingController,PublicBillingController,PublicCatalogController,PublicController,UsersController,OperationsController,MediaController,BookingController,BookingAdminController,StripeWebhookController,RetiredPortalController,PlanAdminController,BillingAdminController,CatalogAdminController,ContentController],providers:[DeskStartService,SeoService,SystemSettingsService,N8nEventsService,CrmWebhookWorker,WorkspaceSyncService,WorkspaceLiveService,WorkspaceCloneService,KisiClient,KisiService,CoworkingDaysService,ReminderService,MarketingService,UnpaidOrderCancellationService,CardService,AccountLifecycle,PlanChangeService,AccountService,BillingService,BillingWebhookService,CatalogService,R2StorageService,{provide:APP_GUARD,useClass:WsjThrottlerGuard}],exports:[R2StorageService]})
export class AppModule{}
export async function createApplication(moduleType:any=AppModule){if(!process.env.JWT_SECRET||process.env.JWT_SECRET.length<32)throw new Error('JWT_SECRET must contain at least 32 characters');
// Required billing configuration is reported once at startup. Missing values are
// never silently bypassed: checkout fails closed and webhooks reject unsigned payloads.
if(!stripeSecretKey())console.warn('[startup] The Stripe secret key for the active mode ('+stripeMode()+') is not set: checkout and subscription endpoints will fail until it is configured.');
if(!stripeWebhookSecret())console.warn('[startup] The Stripe webhook secret for the active mode ('+stripeMode()+') is not set: Stripe webhooks will be rejected. Configure a dedicated signing secret for the /api/webhooks/stripe endpoint.');
const origins=frontendOrigins();
// rawBody:true makes req.rawBody available on every request (Buffer, alongside
// the normal parsed JSON body) without disabling JSON parsing elsewhere. The
// Stripe webhook handler needs the exact raw bytes to verify its signature.
const app=await NestFactory.create<NestExpressApplication>(moduleType,{bodyParser:true,rawBody:true});app.set('trust proxy','loopback');app.use(requestIdMiddleware);app.use(helmet({crossOriginResourcePolicy:{policy:'cross-origin'}}));app.use(cookieParser());app.enableCors({origin:(origin,callback)=>callback(null,!origin||origins.includes(origin)),credentials:true});app.setGlobalPrefix('api');// enableImplicitConversion is intentionally OFF: with real decorator metadata
// (this build always emits it), an Array-typed field with no explicit @Type
// silently coerces a stray object/string into an empty array instead of being
// rejected, and an unguarded Boolean field coerces any non-empty string
// (including the literal "false") to true. Every field that legitimately needs
// string->number/date conversion already carries an explicit @Type/@IsDateString.
 app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true,transformOptions:{enableImplicitConversion:false}}));app.useGlobalFilters(new Errors());app.enableShutdownHooks();app.useStaticAssets(path.resolve(process.env.UPLOAD_DIR||'uploads'),{prefix:'/uploads/',setHeaders:(res:any)=>{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");}});if(process.env.NODE_ENV!=='production'||process.env.SWAGGER_ENABLED==='true'){const doc=SwaggerModule.createDocument(app,new DocumentBuilder().setTitle('Workspace Junction API').setVersion('1.0').addBearerAuth().build());SwaggerModule.setup('api/docs',app,doc);}return app;}

