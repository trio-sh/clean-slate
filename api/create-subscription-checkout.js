// Vercel Serverless Function for Creating Stripe Subscription Checkout Sessions with Connect
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

const stripe = new Stripe(process.env.STRIPE_PLATFORM_SECRET_KEY);

// Platform commission, hard-coded on purpose (do not read from env vars).
const PLATFORM_FEE_PERCENT = 0;
const supabase = createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.VITE_SUPABASE_ANON_KEY
);

export default async function handler(req, res) {
  // Only allow POST requests
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    let {
      planId,
      planName,
      price,
      interval, // 'month' or 'year'
      customerId,
      customerEmail,
      successUrl,
      cancelUrl,
    } = req.body;

    // Validation
    if (!planId || !planName || !price || !interval) {
      return res.status(400).json({
        error: 'Missing required fields: planId, planName, price, interval',
      });
    }

    if (!['month', 'year'].includes(interval)) {
      return res.status(400).json({
        error: 'Invalid interval. Must be "month" or "year"',
      });
    }

    // Never trust the price/name sent by the browser: use the plan stored in the database.
    let dbPlan = null;
    try {
      const { data } = await supabase
        .from('subscription_plans')
        .select('name, price, billing_interval, stripe_price_id, is_active')
        .eq('id', planId)
        .maybeSingle();
      dbPlan = data;
    } catch (e) {
      console.error('Plan lookup failed:', e);
    }
    if (dbPlan) {
      if (dbPlan.is_active === false) {
        return res.status(400).json({ error: 'This plan is not available' });
      }
      planName = dbPlan.name;
      price = Number(dbPlan.price);
      interval = dbPlan.billing_interval || interval;
    }

    // Plans synced from Stripe already have a price: use it as is (no duplicate products)
    let stripePrice = null;
    if (dbPlan?.stripe_price_id) {
      try {
        const existing = await stripe.prices.retrieve(dbPlan.stripe_price_id, {
          stripeAccount: process.env.STRIPE_CONNECTED_ACCOUNT_ID,
        });
        if (existing.active) stripePrice = existing;
      } catch (e) {
        // Stale id (e.g. from an older connected account): fall back to find-or-create below
        console.warn('Stored stripe_price_id not usable, falling back:', e.message);
      }
    }

    // Create or retrieve Stripe product
    let product;
    if (!stripePrice) try {
      // Try to retrieve existing product by metadata (from connected account)
      const products = await stripe.products.list(
        {
          limit: 100,
        },
        {
          stripeAccount: process.env.STRIPE_CONNECTED_ACCOUNT_ID,
        }
      );
      product = products.data.find((p) => p.metadata.plan_id === planId);

      if (!product) {
        // Create new product if not found (on connected account)
        product = await stripe.products.create(
          {
            name: planName,
            metadata: {
              plan_id: planId,
            },
          },
          {
            stripeAccount: process.env.STRIPE_CONNECTED_ACCOUNT_ID,
          }
        );
      }
    } catch (error) {
      console.error('Product creation error:', error);
      throw error;
    }

    // Create or retrieve price
    if (!stripePrice) try {
      const prices = await stripe.prices.list(
        {
          product: product.id,
          active: true,
          limit: 100,
        },
        {
          stripeAccount: process.env.STRIPE_CONNECTED_ACCOUNT_ID,
        }
      );

      // Find matching price
      stripePrice = prices.data.find(
        (p) =>
          p.unit_amount === Math.round(price * 100) &&
          p.recurring?.interval === interval
      );

      if (!stripePrice) {
        // Create new price if not found (on connected account)
        stripePrice = await stripe.prices.create(
          {
            product: product.id,
            unit_amount: Math.round(price * 100), // Convert to cents
            currency: 'cad',
            recurring: {
              interval: interval,
            },
            metadata: {
              plan_id: planId,
            },
          },
          {
            stripeAccount: process.env.STRIPE_CONNECTED_ACCOUNT_ID,
          }
        );
      }
    } catch (error) {
      console.error('Price creation error:', error);
      throw error;
    }

    // Platform commission is hard-coded (no env var). 0 = no fee on Amani's payments.
    const feePercent = PLATFORM_FEE_PERCENT;

    // Create checkout session with Stripe Connect
    const sessionParams = {
      mode: 'subscription',
      payment_method_types: ['card'], // Explicitly enable card payments for CAD
      line_items: [
        {
          price: stripePrice.id,
          quantity: 1,
        },
      ],
      success_url:
        successUrl ||
        `${process.env.VITE_APP_URL || 'https://amanicleaners.com'}/subscription-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:
        cancelUrl ||
        `${process.env.VITE_APP_URL || 'https://amanicleaners.com'}/subscriptions`,
      allow_promotion_codes: true,
      billing_address_collection: 'required',
      // Note: customer_creation is not needed in subscription mode - Stripe creates customers automatically
      metadata: {
        plan_id: planId,
        customer_id: customerId || '',
        platform_fee_percent: feePercent.toString(),
      },
      // Stripe Connect: Take application fee on recurring payments
      subscription_data: {
        ...(feePercent > 0 ? { application_fee_percent: feePercent } : {}),
        metadata: {
          plan_id: planId,
        },
      },
    };

    // Add customer email if provided
    if (customerEmail) {
      sessionParams.customer_email = customerEmail;
    }

    const session = await stripe.checkout.sessions.create(
      sessionParams,
      {
        stripeAccount: process.env.STRIPE_CONNECTED_ACCOUNT_ID,
      }
    );

    return res.status(200).json({
      success: true,
      sessionId: session.id,
      sessionUrl: session.url,
    });
  } catch (error) {
    console.error('Stripe checkout session creation error:', error);
    return res.status(500).json({
      error: 'Failed to create checkout session',
      message: error.message,
    });
  }
}
