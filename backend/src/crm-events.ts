/** Website events sent to the CRM. No imports: read by the settings bootstrap. */
export const CRM_EVENTS = {
  'account.created': {env: 'CRM_WEBHOOK_ACCOUNT_CREATED', label: 'Account created', help: 'A paid checkout created a customer account (setup email sent).'},
  'account.activated': {env: 'CRM_WEBHOOK_ACCOUNT_ACTIVATED', label: 'Account activated', help: 'The customer set a password and activated the account.'},
  'checkout.started': {env: 'CRM_WEBHOOK_CHECKOUT_STARTED', label: 'Checkout started', help: 'A visitor reached the payment step (order created, not yet paid).'},
  'checkout.abandoned': {env: 'CRM_WEBHOOK_CHECKOUT_ABANDONED', label: 'Checkout abandoned', help: 'A checkout expired without payment.'},
  'payment.succeeded': {env: 'CRM_WEBHOOK_PAYMENT_SUCCEEDED', label: 'Payment received (order paid)', help: 'An order was paid (Stripe confirmed).'},
  'payment.failed': {env: 'CRM_WEBHOOK_PAYMENT_FAILED', label: 'Payment failed', help: 'An order payment or subscription invoice failed.'},
  'subscription.renewed': {env: 'CRM_WEBHOOK_SUBSCRIPTION_RENEWED', label: 'Subscription renewed', help: 'A recurring invoice was paid for a new billing period.'},
  'subscription.cancelled': {env: 'CRM_WEBHOOK_SUBSCRIPTION_CANCELLED', label: 'Subscription cancelled', help: 'A subscription was cancelled or scheduled to cancel.'},
  'refund.issued': {env: 'CRM_WEBHOOK_REFUND_ISSUED', label: 'Refund issued', help: 'Stripe confirmed a refund on an order.'},
  'inquiry.submitted': {env: 'CRM_WEBHOOK_INQUIRY_SUBMITTED', label: 'Contact form inquiry', help: 'The website contact / inquiry form was submitted.'},
  'newsletter.subscribed': {env: 'CRM_WEBHOOK_NEWSLETTER_SUBSCRIBED', label: 'Newsletter subscribed', help: 'A newsletter sign-up was confirmed (double opt-in).'},
  'support.requested': {env: 'CRM_WEBHOOK_SUPPORT_REQUESTED', label: 'Support request', help: 'A customer sent a support, refund or account-closure request from the dashboard.'},
} as const;
export type CrmEvent = keyof typeof CRM_EVENTS;

/** What each payload field means, shown in Admin → CRM webhooks. */
export const CRM_FIELD_INFO: Record<string, string> = {
  event: 'Event code, e.g. payment.succeeded', event_label: 'Event name in plain words', event_id: 'Unique ID of this event (same on retries)', occurred_at: 'When the event happened (ISO time, UTC)', source: 'Always workspacejunction.com', test: 'true only on test sends',
  customer_id: 'Website customer ID', email: 'Customer email (lower case)', full_name: 'Full name', first_name: 'First name', last_name: 'Last name', phone: 'Phone number', company: 'Company / business name', account_status: 'Website account state (GUEST, PENDING_SETUP, ACTIVE)', marketing_opt_in: 'true if they agreed to marketing',
  order_id: 'Website order ID', order_status: 'Order state (PENDING, PAID, EXPIRED, FAILED)', order_type: 'one_time or subscription', amount: 'Amount due now, in dollars', amount_cents: 'Amount due now, in cents', subtotal: 'Subtotal in dollars', discount: 'Discount in dollars', tax: 'Tax in dollars', currency: 'Currency code, e.g. USD', recurring_amount: 'Recurring charge in dollars', recurring_interval: 'month or year', coupon_code: 'Coupon used', payment_method: 'stripe or manual', items: 'Items bought, one line', item_list: 'Items bought, as a list', item_count: 'Number of items', order_created_at: 'When the order was created', paid_at: 'When it was paid', stripe_reference: 'Stripe checkout reference', checkout_status: 'pending_payment, pending_manual_payment or expired',
  setup_email_sent: 'true when the account setup email was queued', activated_at: 'When the customer activated the account',
  failure_source: 'checkout or invoice', invoice_id: 'Stripe invoice ID', amount_due: 'Amount that failed, in dollars', plan_name: 'Plan / package name', grace_ends_at: 'Last day of access before suspension', invoice_url: 'Link to pay the invoice',
  subscription_id: 'Website subscription ID', service_type: 'Service, e.g. virtual-office', subscription_status: 'Stripe subscription state', access_status: 'Access state on the website', interval: 'month or year', price: 'Price per period in dollars', current_period_end: 'End of the paid period', cancel_at_period_end: 'true if it ends at period end', cancel_at: 'When it will end', amount_paid: 'Amount paid in dollars', cancellation_status: 'cancelled or cancellation_scheduled',
  refund_id: 'Stripe refund ID', refund_amount: 'Refund in dollars', refund_currency: 'Refund currency', refund_status: 'Refund state from Stripe',
  inquiry_id: 'Website inquiry ID', service: 'Service picked on the form', message: 'Message typed on the form', inquiry_source: 'Where the inquiry came from',
  subscriber_id: 'Newsletter subscriber ID', signup_source: 'Where they signed up', confirmed_at: 'When they confirmed',
  request_id: 'Support request ID', request_type: 'GENERAL, BILLING, REFUND, CLOSURE …', subject: 'Request subject', reference: 'Order or booking it refers to',
};

/** Fixed business values that can be added to any webhook from a dropdown. */
export const CRM_SITE_VALUES: Record<string, {label: string; value: () => string}> = {
  'site.name': {label: 'Business name (Workspace Junction)', value: () => 'Workspace Junction'},
  'site.url': {label: 'Website address', value: () => (process.env.FRONTEND_URL || 'https://workspacejunction.com').split(',')[0].trim().replace(/\/$/, '')},
  'site.phone': {label: 'Business phone', value: () => '(773) 986-1908'},
  'site.address': {label: 'Business address', value: () => '1S280 Summit Ave, Unit E2 Suite 1, Oakbrook Terrace, IL 60181'},
  'site.location': {label: 'Location name', value: () => 'Oakbrook Terrace, IL'},
};
