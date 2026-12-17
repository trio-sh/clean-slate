// Vercel Serverless Function for Stripe Webhook Handling
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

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

const updateOrder = (orderId, patch) =>
  rpc('webhook_update_order', { p_order_id: String(orderId), p_patch: patch });

const upsertSubscription = (row) => rpc('webhook_upsert_subscription', { p_row: row });

// Payments run on Amani's connected account; Connect events carry event.account
function stripeOpts(event) {
  return { stripeAccount: event.account || process.env.STRIPE_CONNECTED_ACCOUNT_ID };
}

function periodOf(sub) {
  const item = sub.items?.data?.[0];
  const start = sub.current_period_start ?? item?.current_period_start;
  const end = sub.current_period_end ?? item?.current_period_end;
  return {
    current_period_start: start ? new Date(start * 1000).toISOString() : null,
    current_period_end: end ? new Date(end * 1000).toISOString() : null,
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

async function handleCheckoutCompleted(session, opts) {
  console.log('Checkout completed:', session.id);

  const orderId = session.metadata?.order_id;
  const planId = session.metadata?.plan_id;

  if (orderId) {
    await updateOrder(orderId, {
      payment_status: 'paid',
      stripe_session_id: session.id,
    });
  }

  if (planId && session.subscription) {
    const customerId = session.metadata?.customer_id;
    if (customerId) {
      // Real billing period (annual plans are 1 year, not 30 days)
      const sub = await stripe.subscriptions.retrieve(session.subscription, {}, opts);
      await upsertSubscription({
        customer_id: customerId,
        plan_id: planId,
        stripe_subscription_id: session.subscription,
        stripe_customer_id: session.customer,
        status: sub.status,
        ...periodOf(sub),
      });
    }
  }
}

async function handlePaymentSucceeded(paymentIntent) {
  console.log('Payment succeeded:', paymentIntent.id);

  const orderId = paymentIntent.metadata?.order_id;
  if (orderId) {
    await updateOrder(orderId, {
      payment_status: 'paid',
      stripe_payment_intent_id: paymentIntent.id,
    });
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
    status: subscription.status,
    ...periodOf(subscription),
  });
}

async function handleSubscriptionCancelled(subscription) {
  console.log('Subscription cancelled:', subscription.id);

  await upsertSubscription({
    stripe_subscription_id: subscription.id,
    status: 'cancelled',
    cancelled_at: new Date().toISOString(),
  });
}

// Renewals: extend the period when an invoice is paid (key for annual plans)
async function handleInvoicePaid(invoice, opts) {
  const subId = invoice.subscription || invoice.parent?.subscription_details?.subscription;
  if (!subId) return;
  const sub = await stripe.subscriptions.retrieve(subId, {}, opts);
  await upsertSubscription({
    stripe_subscription_id: subId,
    status: sub.status,
    ...periodOf(sub),
  });
}

async function handleInvoiceFailed(invoice) {
  const subId = invoice.subscription || invoice.parent?.subscription_details?.subscription;
  if (!subId) return;
  await upsertSubscription({ stripe_subscription_id: subId, status: 'past_due' });
}
