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
  'booking.confirmed': {env: 'CRM_WEBHOOK_BOOKING_CONFIRMED', label: 'Booking confirmed (days and times)', help: 'A paid order that books something: coworking days, a dedicated desk start date, or a studio / meeting room date and time. Every selected day and time is included.'},
  'booking.day_changed': {env: 'CRM_WEBHOOK_BOOKING_DAY_CHANGED', label: 'Booking day changed', help: 'A customer moved a coworking day or changed their dedicated desk start date. Includes the old and new date and all current days.'},
  'subscription.access_changed': {env: 'CRM_WEBHOOK_SUBSCRIPTION_ACCESS', label: 'Access status changed', help: 'A subscription\'s access changed: PENDING, ACTIVE, PAST_DUE (payment failed, still in grace), SUSPENDED (grace over / unpaid / paused) or ENDED. Sent once per change with the old and new status and the reason.'},
  'subscription.auto_renew_changed': {env: 'CRM_WEBHOOK_SUBSCRIPTION_AUTO_RENEW', label: 'Auto-renew switched on or off', help: 'Auto-renew was turned off (subscription will end at the period end) or turned back on, by the customer, the team or in Stripe.'},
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

/* ───────────── Customer emails that GoHighLevel can send instead of the website ───────────── */

export type CrmEmailInfo = {template: string; label: string; help: string; group: string; critical?: boolean; isNew?: boolean};
/**
 * One event per customer email. The website still decides when an email is due and renders the exact
 * wording; the webhook carries subject, text, branded HTML, the action link and the structured details.
 * critical = sign-in/security emails: they can never be switched off and fall back to the website.
 * isNew = emails the website did not send before: they start switched off.
 */
export const CRM_EMAIL_EVENTS = {
  'email.account_setup': {template: 'account_setup', group: 'Account', critical: true, label: 'Email: Account setup (set your password)', help: 'After a first card purchase: link to choose a password and activate the account (works once, 24 hours).'},
  'email.login_link': {template: 'login_link', group: 'Account', critical: true, label: 'Email: Sign-in link', help: 'Passwordless sign-in link the customer asked for (works once, 15 minutes).'},
  'email.password_reset': {template: 'password_reset', group: 'Account', critical: true, label: 'Email: Forgot password', help: 'Link to choose a new password (works once, 30 minutes).'},
  'email.password_changed': {template: 'password_changed', group: 'Account', label: 'Email: Password changed', help: 'Security notice after the password was changed.'},
  'email.email_change_verify': {template: 'email_change_verify', group: 'Account', critical: true, label: 'Email: Confirm new email address', help: 'Sent to the NEW address with a confirmation link (works once, 60 minutes).'},
  'email.email_change_notice': {template: 'email_change_notice', group: 'Account', label: 'Email: Email change requested', help: 'Security notice to the CURRENT address that a change was requested.'},
  'email.email_changed': {template: 'email_changed', group: 'Account', label: 'Email: Email address changed', help: 'Security notice after the sign-in email was changed.'},
  'email.claim_available': {template: 'claim_available', group: 'Account', label: 'Email: Purchase waiting for your account', help: 'Someone bought with an existing account email without signing in; asks them to claim it.'},
  'email.card_missing': {template: 'card_missing', group: 'Billing', label: 'Email: Add a payment card', help: 'The account has no saved card, so renewals cannot be collected.'},
  'email.purchase_receipt': {template: 'purchase_receipt', group: 'Billing', label: 'Email: Purchase receipt', help: 'Receipt after a paid order, with items and amounts.'},
  'email.payment_failed': {template: 'payment_failed', group: 'Billing', label: 'Email: Payment failed', help: 'A subscription or invoice payment did not go through.'},
  'email.plan_change': {template: 'plan_change', group: 'Billing', label: 'Email: Plan changed', help: 'Confirms an upgrade, downgrade or scheduled plan change.'},
  'email.cancellation_scheduled': {template: 'cancellation_scheduled', group: 'Billing', label: 'Email: Subscription will not renew', help: 'Cancellation scheduled; access continues until the period ends.'},
  'email.cancellation_withdrawn': {template: 'cancellation_withdrawn', group: 'Billing', label: 'Email: Cancellation withdrawn', help: 'The scheduled cancellation was undone; it renews as usual.'},
  'email.renewal_reminder': {template: 'renewal_reminder', group: 'Billing', label: 'Email: Renewal reminder', help: '7 days before a yearly and 3 days before a monthly renewal (customers can turn it off).'},
  'email.invoice_due': {template: 'invoice_due', group: 'Billing', isNew: true, label: 'Email: New invoice to pay', help: 'A Stripe invoice that must be paid by link (not auto-charged) was issued. Includes the pay link and PDF.'},
  'email.invoice_reminder': {template: 'invoice_reminder', group: 'Billing', isNew: true, label: 'Email: Invoice reminder', help: 'Unpaid invoice with a due date: 3 days before, on the due date, and 3 days overdue (stage is in reminder_stage).'},
  'email.booking_reminder': {template: 'booking_reminder', group: 'Bookings', label: 'Email: Booking reminder', help: 'About a day before a paid, scheduled booking (customers can turn it off).'},
  'email.inquiry_received': {template: 'inquiry_received', group: 'Contact', label: 'Email: We received your message', help: 'Acknowledgement after the website contact form (once per address per day).'},
  'email.support_reply': {template: 'support_reply', group: 'Contact', label: 'Email: Support reply', help: 'A team member answered a support request in admin.'},
  'email.newsletter_confirm': {template: 'newsletter_confirm', group: 'Contact', label: 'Email: Confirm newsletter sign-up', help: 'Double opt-in link after a newsletter sign-up (expires in 7 days).'},
} as const satisfies Record<string, CrmEmailInfo>;
export type CrmEmailEvent = keyof typeof CRM_EMAIL_EVENTS;
export const EMAIL_TEMPLATES = Object.fromEntries(Object.entries(CRM_EMAIL_EVENTS).map(([event, info]) => [info.template, event])) as Record<string, CrmEmailEvent>;

Object.assign(CRM_FIELD_INFO, {
  booking_types: 'What was booked: coworking_days, dedicated_desk, time_slot', booking_summary: 'Everything booked, in one readable line', service_types: 'Services in the order, e.g. coworking, dedicated, podcast-studio',
  coworking_days: 'Selected coworking days (YYYY-MM-DD list)', coworking_days_text: 'Selected coworking days, readable', coworking_days_count: 'How many coworking days', coworking_window_start: 'First day the coworking pack can be used', coworking_window_end: 'Last day the coworking pack can be used', coworking_first_day: 'First booked coworking day', coworking_next_day: 'Next upcoming coworking day',
  desk_start_date: 'Dedicated desk start date (YYYY-MM-DD)', desk_end_date: 'Dedicated desk last day (YYYY-MM-DD)', desk_start_text: 'Dedicated desk start date, readable', desk_end_text: 'Dedicated desk last day, readable', desk_days: 'Length of the desk reservation in days',
  booking_start: 'Start of the timed booking (ISO time)', booking_end: 'End of the timed booking (ISO time)', booking_start_text: 'Start of the timed booking, readable (Chicago time)', booking_end_text: 'End of the timed booking, readable', booking_hours: 'Length of the timed booking in hours', booking_service: 'What the timed booking is for',
  change_type: 'coworking_day or desk_start_date', changed_from: 'Old date (YYYY-MM-DD)', changed_to: 'New date (YYYY-MM-DD)', changed_from_text: 'Old date, readable', changed_to_text: 'New date, readable', changed_by: 'Who made the change', changed_at: 'When it was changed',
  access_from: 'Access status before the change', access_to: 'Access status now', access_reason: 'Why it changed: first_payment, payment_received, payment_failed, grace_period_ended, unpaid, paused, subscription_ended, stripe_update', has_access: 'true while the customer may use the service (ACTIVE or PAST_DUE in grace)', grace_ends_at: 'Last day of grace after a failed payment', paid_until: 'End of the paid period', latest_invoice_url: 'Link to pay the latest invoice',
  auto_renew: 'on or off', auto_renew_changed_at: 'When auto-renew was switched', renews_on: 'Next renewal date when auto-renew is on', access_ends_on: 'Last day of access when auto-renew is off',
});
Object.assign(CRM_FIELD_INFO, {
  email_type: 'Which website email this is, e.g. password_reset', to_email: 'Address the email must go to', email_subject: 'Subject line written by the website', email_text: 'Full email text written by the website (plain text)', email_html: 'Full email in the website’s branded HTML design (use as the email body)', action_url: 'Main link in the email (sign-in, reset, pay, confirm…)', action_label: 'Short name of the main link', link_expires: 'How long the main link works',
  service_name: 'Booked service', when: 'Date and time of the booking', duration: 'Booking length', date: 'Date shown in the email', last_access: 'Last day of access', summary: 'Summary of the change', new_email_masked: 'New email address (partly hidden)', author_name: 'Team member who replied',
  invoice_number: 'Invoice number', invoice_pdf_url: 'Link to the invoice PDF', due_date: 'Invoice due date', reminder_stage: 'before_due, due_today or overdue', days_until_due: 'Days until due (negative when overdue)',
});

/* ───────────── Package names exactly as in the "Packages" sheet (subscription_type column) ───────────── */

/**
 * Catalog package slug → exact `subscription_type` value of the Packages sheet (Workspace Growth - Weekly
 * Reports, Sheet 2). n8n / GoHighLevel match on this text, so it must stay character-for-character equal.
 * Packages that are not in the sheet fall back to "<Service> - <Package name>".
 */
export const PACKAGE_SHEET_NAMES: Record<string, string> = {
  'coworking-bronze': 'Coworking - Bronze',
  'coworking-silver': 'Coworking - Silver',
  'coworking-gold': 'Coworking - Gold',
  'coworking-platinum': 'Coworking - Platinum',
  'podcast-solo-starter': 'Podcast Studio - Solo Creator Studio (Starter Podcast Session)',
  'podcast-solo-standard': 'Podcast Studio - Solo Creator Studio (Starter Podcast Session)',
  'podcast-solo-production': 'Podcast Studio - Solo Creator Studio (Starter Podcast Session)',
  'podcast-interview-starter': 'Podcast Studio - Interview Studio (Starter Podcast Session)',
  'podcast-interview-standard': 'Podcast Studio - Interview Studio (Starter Podcast Session)',
  'podcast-interview-production': 'Podcast Studio - Interview Studio (Starter Podcast Session)',
  'podcast-panel-starter': 'Podcast Studio - Panel Podcast Studio (Starter Podcast Session)',
  'podcast-panel-standard': 'Podcast Studio - Panel Podcast Studio (Starter Podcast Session)',
  'podcast-panel-production': 'Podcast Studio - Panel Podcast Studio (Starter Podcast Session)',
  'podcast-premium-starter': 'Podcast Studio - Premium Video Podcast Studio (Starter Podcast Session)',
  'podcast-premium-standard': 'Podcast Studio - Premium Video Podcast Studio (Starter Podcast Session)',
  'podcast-premium-production': 'Podcast Studio - Premium Video Podcast Studio (Starter Podcast Session)',
  'dedicated-desk-performance': 'Dedicated Desk - Performance Dedicated Desk',
  'dedicated-desk-classic': 'Dedicated Desk - Classic Dedicated Desk',
  'virtual-office-plus': 'Virtual Office Plus',
  'virtual-office-standard': 'Virtual Office',
  'business-address-monthly': 'Business Address',
  'mailbox-rental-30-days': 'Mailbox Rental',
  'mailbox-prepay-7-months': 'Mailbox Rental',
  'mailbox-prepay-12-months': 'Mailbox Rental',
  'mailbox-rental-monthly-flex': 'Mailbox Rental',
  'mailbox-rental-annual': 'Mailbox Rental',
  'llc-basic-package': 'LLC Services - Basic Package',
  'llc-professional-package': 'LLC Services - Professional Package',
  'llc-premium-package': 'LLC Services - Premium Package',
  'photo-studio-hourly': 'PhotoStudio - Hourly Booking',
  'photo-studio-monthly-creator': 'PhotoStudio - Monthly Creator Plan',
  'photo-studio-half-day': 'PhotoStudio - Half Day',
  'photo-studio-full-day': 'PhotoStudio - Full Day',
  'room-board': 'Meeting Rooms - Board Room',
  'room-conference': 'Meeting Rooms - Conference Room',
  'room-collaboration': 'Meeting Rooms - Collaboration Room',
  'room-huddle': 'Meeting Rooms - Huddle room',
  'events-premium-package': 'Events Space - Premium Event Package',
  'events-professional-package': 'Events Space - Professional Package',
  'events-community-package': 'Events Space - Community Package',
  'workshops-community-hourly': 'Workshops - Community Workshop (Entry Tier)',
  'workshops-community-half-day': 'Workshops - Community Workshop (Entry Tier)',
  'workshops-community-full-day': 'Workshops - Community Workshop (Entry Tier)',
  'workshops-professional-hourly': 'Workshops - Professional Workshop (Most Popular)',
  'workshops-professional-half-day': 'Workshops - Professional Workshop (Most Popular)',
  'workshops-professional-full-day': 'Workshops - Professional Workshop (Most Popular)',
  'workshops-signature-hourly': 'Workshops - Signature Workshop Event',
  'workshops-signature-half-day': 'Workshops - Signature Workshop Event',
  'workshops-signature-full-day': 'Workshops - Signature Workshop Event',
  'webinars-virtual-half-day': 'Webinars - Virtual Webinar (Remote Only)',
  'webinars-hybrid-half-day': 'Webinars - Hybrid Webinar (In-Person + Online)',
  'webinars-hybrid-full-day': 'Webinars - Hybrid Webinar (In-Person + Online)',
  'webinars-studio-half-day': 'Webinars - Studio Webinar Production (Premium)',
  'webinars-studio-full-day': 'Webinars - Studio Webinar Production (Premium)',
  'membership-community-monthly': 'Memberships - Community Membership',
  'membership-community-yearly': 'Memberships - Community Membership',
  'membership-professional-monthly': 'Memberships - Professional Membership',
  'membership-professional-yearly': 'Memberships - Professional Membership',
  'membership-founder-pro-monthly': 'Memberships - Founder Pro Membership',
  'membership-founder-pro-yearly': 'Memberships - Founder Pro Membership',
};
const SERVICE_SHEET_PREFIX: Record<string, string> = {'coworking': 'Coworking', 'podcast-studio': 'Podcast Studio', 'dedicated': 'Dedicated Desk', 'virtual-office': 'Virtual Office', 'business-address': 'Business Address', 'virtual-mailbox': 'Mailbox Rental', 'llc-setup': 'LLC Services', 'photo-studio': 'PhotoStudio', 'meeting-rooms': 'Meeting Rooms', 'events': 'Events Space', 'workshops': 'Workshops', 'webinars': 'Webinars', 'memberships': 'Memberships'};
/** Exact sheet name for a package; unknown packages become "<Service> - <Package name>". */
export function packageSheetName(slug: string | null | undefined, serviceType?: string | null, name?: string | null): string {
  if (slug && PACKAGE_SHEET_NAMES[slug]) return PACKAGE_SHEET_NAMES[slug];
  const clean = String(name || '').replace(/\s+[—–-]\s+.*$/, '').trim();
  const prefix = serviceType ? SERVICE_SHEET_PREFIX[serviceType] : '';
  return prefix && clean && clean !== prefix ? prefix + ' - ' + clean : clean || prefix || '';
}
Object.assign(CRM_FIELD_INFO, {
  subscription_type: 'Package name exactly as in the Packages sheet (subscription_type column), e.g. Coworking - Gold',
  subscription_types: 'Every package in the order, as Packages-sheet names',
});
