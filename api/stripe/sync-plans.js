// Vercel Serverless Function: sync Stripe products (Amani's connected account) into the DB.
// Stripe owns billing (name, price, interval, ids, active). Features / pounds / validity are
// controlled by the code catalog (src/config/planCatalog.js) and the database, so a normal
// sync never overwrites them. Pass { "reseed": true } to push the catalog into the DB.
// Writes go through the guarded admin_sync_plan() function (publishable key + WEBHOOK_DB_SECRET).
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import { catalogEntry } from '../../src/config/planCatalog.js';

const stripe = new Stripe(process.env.STRIPE_PLATFORM_SECRET_KEY);
const supabase = createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.VITE_SUPABASE_ANON_KEY
);

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const secret = process.env.WEBHOOK_DB_SECRET;
    if (!secret) throw new Error('WEBHOOK_DB_SECRET is not set');
    const reseed = req.body?.reseed === true;

    const products = await stripe.products.list(
      { active: true, expand: ['data.default_price'], limit: 100 },
      { stripeAccount: process.env.STRIPE_CONNECTED_ACCOUNT_ID }
    );

    const syncedPlans = [];
    const errors = [];

    for (const product of products.data) {
      try {
        const prices = await stripe.prices.list(
          { product: product.id, active: true },
          { stripeAccount: process.env.STRIPE_CONNECTED_ACCOUNT_ID }
        );
        const price =
          prices.data.find((p) => p.id === product.default_price?.id) || prices.data[0];
        if (!price) {
          errors.push({ product: product.id, error: 'No active price found' });
          continue;
        }

        const entry = catalogEntry(product.metadata?.plan_key);
        const planData = {
          stripe_product_id: product.id,
          stripe_price_id: price.id,
          name: product.name,
          description: product.description || '',
          price: price.unit_amount / 100,
          billing_interval: price.recurring?.interval || 'month',
          is_active: product.active,
          // Seed values for NEW plans only (a normal sync never overwrites these in the DB)
          slug: entry?.slug || slugify(product.name),
          pounds_included: entry?.pounds_included ?? parseInt(product.metadata?.pounds_included || '0', 10),
          validity_days: entry?.validity_days ?? parseInt(product.metadata?.validity_days || '30', 10),
          features: entry?.features ?? [],
          reseed,
        };

        const { data, error } = await supabase.rpc('admin_sync_plan', {
          p_secret: secret,
          p_plan: planData,
        });
        if (error) throw new Error(error.message);
        syncedPlans.push({ action: data?.action, name: product.name, id: data?.id });
      } catch (productError) {
        errors.push({ product: product.id, error: productError.message });
      }
    }

    return res.status(200).json({
      success: true,
      synced: syncedPlans.length,
      plans: syncedPlans,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error) {
    console.error('Sync error:', error);
    return res.status(500).json({
      error: 'Failed to sync plans',
      message: error.message,
    });
  }
}
