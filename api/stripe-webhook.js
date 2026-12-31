// Vercel Serverless Function for Stripe Webhook Handling
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import nodemailer from 'nodemailer';

// Who gets told when a customer pays (hard-coded; override-free on purpose)
const OWNER_NOTIFY_EMAIL = 'amaniscleaners@gmail.com';

const stripe = new Stripe(process.env.STRIPE_PLATFORM_SECRET_KEY);

// Uses the PUBLISHABLE (anon) key. All writes go through guarded Postgres
// functions (see supabase/webhook-rpc.sql) that require WEBHOOK_DB_SECRET,
// so no service role key is needed.
const supabase = createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.VITE_SUPABASE_ANON_KEY
);

async function rpc(fn, args) {
  const secret = process.env.WEBHOOK_DB_SECRET;
  if (!secret) throw new Error('WEBHOOK_DB_SECRET is not set');
  const { error } = await supabase.rpc(fn, { p_secret: secret, ...args });
  if (error) throw new Error(`${fn} failed: ${error.message}`);
}

// Stripe subscription status -> the status values the app uses
function appStatus(stripeStatus) {
  switch (stripeStatus) {
    case 'active':
    case 'trialing':
      return 'active';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
      return 'cancelled';
    case 'incomplete_expired':
      return 'expired';
    default:
      return 'pending_payment';
  }
}

const updateOrder = (orderId, patch) =>
  rpc('webhook_update_order', { p_order_id: String(orderId), p_patch: patch });

const upsertSubscription = (row) => rpc('webhook_upsert_subscription', { p_row: row });

// Payments run on Amani's connected account; Connect events carry event.account
function stripeOpts(event) {
  return { stripeAccount: event.account || process.env.STRIPE_CONNECTED_ACCOUNT_ID };
}

// Maps to customer_subscriptions.start_date / end_date inside the DB function
function periodOf(sub) {
  const item = sub.items?.data?.[0];
  const start = sub.current_period_start ?? item?.current_period_start;
  const end = sub.current_period_end ?? item?.current_period_end;
  return {
    period_start: start ? new Date(start * 1000).toISOString() : null,
    period_end: end ? new Date(end * 1000).toISOString() : null,
  };
}

// Disable body parsing for webhook
export const config = {
  api: {
    bodyParser: false,
  },
};

// Helper to read raw body
async function getRawBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => {
      resolve(data);
    });
    req.on('error', reject);
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;

  try {
    const rawBody = await getRawBody(req);
    event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Handle the event
  try {
    switch (event.type) {
      case 'checkout.session.completed':
        await handleCheckoutCompleted(event.data.object, stripeOpts(event));
        break;

      case 'payment_intent.succeeded':
        await handlePaymentSucceeded(event.data.object);
        break;

      case 'payment_intent.payment_failed':
        await handlePaymentFailed(event.data.object);
        break;

      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        await handleSubscriptionUpdate(event.data.object);
        break;

      case 'customer.subscription.deleted':
        await handleSubscriptionCancelled(event.data.object);
        break;

      case 'invoice.paid':
        await handleInvoicePaid(event.data.object, stripeOpts(event));
        break;

      case 'invoice.payment_failed':
        await handleInvoiceFailed(event.data.object);
        break;

      default:
        console.log(`Unhandled event type ${event.type}`);
    }

    res.status(200).json({ received: true });
  } catch (error) {
    console.error('Error handling webhook event:', error);
    res.status(500).json({ error: 'Webhook handler failed' });
  }
}

// Emails the owner when a customer actually pays. Never throws: a mail problem
// must not make Stripe retry the webhook.
async function notifyOwnerOfPayment(session) {
  try {
    const pass = process.env.SMTP_PASSWORD;
    if (!pass) {
      console.error('Payment notification skipped: SMTP_PASSWORD is not set');
      return;
    }
    if (session.payment_status && session.payment_status !== 'paid') return;

    const user = process.env.SMTP_USER || OWNER_NOTIFY_EMAIL;
    const amount = ((session.amount_total || 0) / 100).toFixed(2);
    const currency = (session.currency || 'cad').toUpperCase();
    const isSub = session.mode === 'subscription';
    const orderId = session.metadata?.order_id;
    const name = session.customer_details?.name || session.metadata?.customer_name || 'Customer';
    const email = session.customer_details?.email || session.customer_email || '-';
    const what = isSub ? 'Subscription' : orderId ? `Order ${orderId}` : 'Payment';

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: parseInt(process.env.SMTP_PORT || '587', 10),
      secure: parseInt(process.env.SMTP_PORT || '587', 10) === 465,
      auth: { user, pass },
    });

    await transporter.sendMail({
      from: `"${process.env.SMTP_FROM_NAME || "Amani's Cleaners"}" <${process.env.SMTP_FROM_EMAIL || 'info@amanicleaners.com'}>`,
      to: OWNER_NOTIFY_EMAIL,
      subject: `💰 Payment received: $${amount} ${currency} - ${what}`,
      html: `<h2>Payment received</h2>
        <p><b>${what}</b></p>
        <p>Amount: <b>$${amount} ${currency}</b></p>
        <p>Customer: ${name} (${email})</p>
        <p>Stripe session: ${session.id}</p>`,
      envelope: { from: user, to: OWNER_NOTIFY_EMAIL },
    });
  } catch (err) {
    console.error('Payment notification email failed:', err.message);
  }
}

async function handleCheckoutCompleted(session, opts) {
  console.log('Checkout completed:', session.id);

  const orderId = session.metadata?.order_id;
  const planId = session.metadata?.plan_id;

  await notifyOwnerOfPayment(session);

  if (orderId) {
    await updateOrder(orderId, { payment_status: 'paid' });
  }

  if (planId && session.subscription) {
    // metadata.customer_id is the app user's id (see create-subscription-checkout)
    const userId = session.metadata?.customer_id;
    if (userId) {
      const sub = await stripe.subscriptions.retrieve(session.subscription, {}, opts);
      await upsertSubscription({
        user_id: userId,
        plan_id: planId,
        stripe_subscription_id: session.subscription,
        stripe_customer_id: session.customer,
        stripe_session_id: session.id,
        status: appStatus(sub.status),
        ...periodOf(sub),
      });
    }
  }
}

async function handlePaymentSucceeded(paymentIntent) {
  console.log('Payment succeeded:', paymentIntent.id);

  const orderId = paymentIntent.metadata?.order_id;
  if (orderId) {
    await updateOrder(orderId, { payment_status: 'paid' });
  }
}

async function handlePaymentFailed(paymentIntent) {
  console.log('Payment failed:', paymentIntent.id);

  const orderId = paymentIntent.metadata?.order_id;
  if (orderId) {
    await updateOrder(orderId, { payment_status: 'failed' });
  }
}

async function handleSubscriptionUpdate(subscription) {
  console.log('Subscription updated:', subscription.id);

  await upsertSubscription({
    stripe_subscription_id: subscription.id,
    status: appStatus(subscription.status),
    ...periodOf(subscription),
  });
}

async function handleSubscriptionCancelled(subscription) {
  console.log('Subscription cancelled:', subscription.id);

  await upsertSubscription({
    stripe_subscription_id: subscription.id,
    status: 'cancelled',
  });
}

// Renewals: extend the period and refill the allowance when a renewal invoice is paid
async function handleInvoicePaid(invoice, opts) {
  const subId = invoice.subscription || invoice.parent?.subscription_details?.subscription;
  if (!subId) return;
  const sub = await stripe.subscriptions.retrieve(subId, {}, opts);
  await upsertSubscription({
    stripe_subscription_id: subId,
    status: appStatus(sub.status),
    ...periodOf(sub),
    // First invoice (subscription_create) is already handled at checkout; only renewals refill
    reset_pounds: invoice.billing_reason === 'subscription_cycle',
  });
}

async function handleInvoiceFailed(invoice) {
  const subId = invoice.subscription || invoice.parent?.subscription_details?.subscription;
  if (!subId) return;
  await upsertSubscription({ stripe_subscription_id: subId, status: 'past_due' });
}
