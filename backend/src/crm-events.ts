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
