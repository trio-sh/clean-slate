// Create Amani's four ANNUAL subscription plans in Stripe (on the connected account).
// Usage:
//   STRIPE_PLATFORM_SECRET_KEY=sk_live_... STRIPE_CONNECTED_ACCOUNT_ID=acct_... node create-annual-plans.js
// Safe to re-run: existing products (matched by metadata.plan_key) are reused,
// and a new price is only created if the amount or interval changed.
// Afterwards: Admin Dashboard -> Plans -> "Sync with Stripe".
import Stripe from 'stripe';

const CONNECTED_ACCOUNT = process.env.STRIPE_CONNECTED_ACCOUNT_ID;
if (!process.env.STRIPE_PLATFORM_SECRET_KEY || !CONNECTED_ACCOUNT) {
  console.error('Missing STRIPE_PLATFORM_SECRET_KEY or STRIPE_CONNECTED_ACCOUNT_ID (never hardcode keys).');
  process.exit(1);
}
const stripe = new Stripe(process.env.STRIPE_PLATFORM_SECRET_KEY);
const opts = { stripeAccount: CONNECTED_ACCOUNT };

// TODO: set pounds_included per plan once confirmed (0 = not set yet).
const plans = [
  { key: 'amani-essential', name: 'Amani Essential', price: 149, description: 'Amani Essential - annual plan', pounds_included: 0 },
  { key: 'amani-family', name: 'Amani Family', price: 249, description: 'Amani Family - annual plan', pounds_included: 0 },
  { key: 'amani-premium', name: 'Amani Premium', price: 449, description: 'Amani Premium - annual plan', pounds_included: 0 },
  { key: 'amani-group-business', name: 'Amani Group/Business', price: 1850, description: 'Amani Group/Business - annual plan', pounds_included: 0 },
];

async function findProduct(key) {
  const all = await stripe.products.list({ active: true, limit: 100 }, opts);
  return all.data.find((p) => p.metadata?.plan_key === key);
}

for (const plan of plans) {
  try {
    const metadata = {
      plan_key: plan.key,
      pounds_included: String(plan.pounds_included),
      validity_days: '365',
    };
    let product = await findProduct(plan.key);
    if (!product) {
      product = await stripe.products.create(
        { name: plan.name, description: plan.description, metadata },
        opts
      );
    }

    const amount = Math.round(plan.price * 100);
    const prices = await stripe.prices.list({ product: product.id, active: true, limit: 100 }, opts);
    let price = prices.data.find(
      (p) => p.unit_amount === amount && p.currency === 'cad' && p.recurring?.interval === 'year'
    );
    if (!price) {
      price = await stripe.prices.create(
        { product: product.id, unit_amount: amount, currency: 'cad', recurring: { interval: 'year' }, metadata },
        opts
      );
    }
    await stripe.products.update(product.id, { default_price: price.id }, opts);
    console.log(`OK  ${plan.name}: $${plan.price} CAD/year  product=${product.id} price=${price.id}`);
  } catch (err) {
    console.error(`FAIL ${plan.name}: ${err.message}`);
    process.exitCode = 1;
  }
}
console.log('\nNext: Admin Dashboard -> Plans -> "Sync with Stripe".');
