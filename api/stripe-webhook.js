// Vercel Serverless Function for Stripe Webhook Handling
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

const stripe = new Stripe(process.env.STRIPE_PLATFORM_SECRET_KEY);
// Server-side only: the service role key bypasses RLS so the webhook can write.
// Never expose it with a VITE_ prefix.
const supabase = createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY
);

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
      case 'checkout.session.completed': {
        const session = event.data.object;
        await handleCheckoutCompleted(session, stripeOpts(event));
        break;
      }

      case 'payment_intent.succeeded': {
        const paymentIntent = event.data.object;
        await handlePaymentSucceeded(paymentIntent);
        break;
      }

      case 'payment_intent.payment_failed': {
        const paymentIntent = event.data.object;
        await handlePaymentFailed(paymentIntent);
        break;
      }

      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const subscription = event.data.object;
        await handleSubscriptionUpdate(subscription);
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        await handleSubscriptionCancelled(subscription);
        break;
      }

      case 'invoice.paid': {
        await handleInvoicePaid(event.data.object, stripeOpts(event));
        break;
      }

      case 'invoice.payment_failed': {
        await handleInvoiceFailed(event.data.object);
        break;
      }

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
    // Update order payment status
    await supabase
      .from('orders')
      .update({
        payment_status: 'paid',
        stripe_session_id: session.id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', orderId);
  }

  if (planId && session.subscription) {
    const customerId = session.metadata?.customer_id;
    if (customerId) {
      // Use the real billing period (annual plans are 1 year, not 30 days)
      const sub = await stripe.subscriptions.retrieve(session.subscription, {}, opts);
      const row = {
        customer_id: customerId,
        plan_id: planId,
        stripe_subscription_id: session.subscription,
        stripe_customer_id: session.customer,
        status: sub.status,
        ...periodOf(sub),
        updated_at: new Date().toISOString(),
      };
      const { data: existing } = await supabase
        .from('customer_subscriptions')
        .select('id')
        .eq('stripe_subscription_id', session.subscription)
        .maybeSingle();
      if (existing) {
        await supabase.from('customer_subscriptions').update(row).eq('id', existing.id);
      } else {
        await supabase.from('customer_subscriptions').insert({
          id: crypto.randomUUID(),
          ...row,
          created_at: new Date().toISOString(),
        });
      }
    }
  }
}

async function handlePaymentSucceeded(paymentIntent) {
  console.log('Payment succeeded:', paymentIntent.id);

  const orderId = paymentIntent.metadata?.order_id;
  if (orderId) {
    await supabase
      .from('orders')
      .update({
        payment_status: 'paid',
        stripe_payment_intent_id: paymentIntent.id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', orderId);
  }
}

async function handlePaymentFailed(paymentIntent) {
  console.log('Payment failed:', paymentIntent.id);

  const orderId = paymentIntent.metadata?.order_id;
  if (orderId) {
    await supabase
      .from('orders')
      .update({
        payment_status: 'failed',
        updated_at: new Date().toISOString(),
      })
      .eq('id', orderId);
  }
}

async function handleSubscriptionUpdate(subscription) {
  console.log('Subscription updated:', subscription.id);

  // Update subscription in database
  await supabase
    .from('customer_subscriptions')
    .update({
      status: subscription.status,
      ...periodOf(subscription),
      updated_at: new Date().toISOString(),
    })
    .eq('stripe_subscription_id', subscription.id);
}

async function handleSubscriptionCancelled(subscription) {
  console.log('Subscription cancelled:', subscription.id);

  await supabase
    .from('customer_subscriptions')
    .update({
      status: 'cancelled',
      cancelled_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('stripe_subscription_id', subscription.id);
}

// Renewals: extend the period when an invoice is paid (key for annual plans)
async function handleInvoicePaid(invoice, opts) {
  const subId = invoice.subscription || invoice.parent?.subscription_details?.subscription;
  if (!subId) return;
  const sub = await stripe.subscriptions.retrieve(subId, {}, opts);
  await supabase
    .from('customer_subscriptions')
    .update({ status: sub.status, ...periodOf(sub), updated_at: new Date().toISOString() })
    .eq('stripe_subscription_id', subId);
}

async function handleInvoiceFailed(invoice) {
  const subId = invoice.subscription || invoice.parent?.subscription_details?.subscription;
  if (!subId) return;
  await supabase
    .from('customer_subscriptions')
    .update({ status: 'past_due', updated_at: new Date().toISOString() })
    .eq('stripe_subscription_id', subId);
}
