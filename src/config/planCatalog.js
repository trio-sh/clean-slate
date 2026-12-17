// Code-side plan catalog: what each Amani annual plan INCLUDES.
//
// Stripe owns billing only (price, interval, payment). What a plan includes is
// controlled here (code) and in the `subscription_plans` table (database):
//   - New plans synced from Stripe are seeded from this catalog (matched by the
//     Stripe product's metadata.plan_key).
//   - After that the database row is the runtime source of truth and is NEVER
//     overwritten by a normal sync, so you can edit features/pounds in the DB
//     or admin UI safely.
//   - To push this catalog into the database on purpose, call
//     POST /api/stripe/sync-plans with { "reseed": true }.
//
// TODO(Boss): fill in the real entitlements per plan, then reseed once.
// `features` is a list of strings shown to customers; `pounds_included` is the
// laundry weight allowance (0 = not set yet); `validity_days` is the plan length.

export const PLAN_CATALOG = {
  'amani-essential': {
    slug: 'amani-essential',
    pounds_included: 0,
    validity_days: 365,
    features: [],
  },
  'amani-family': {
    slug: 'amani-family',
    pounds_included: 0,
    validity_days: 365,
    features: [],
  },
  'amani-premium': {
    slug: 'amani-premium',
    pounds_included: 0,
    validity_days: 365,
    features: [],
  },
  'amani-group-business': {
    slug: 'amani-group-business',
    pounds_included: 0,
    validity_days: 365,
    features: [],
  },
};

export function catalogEntry(planKey) {
  return PLAN_CATALOG[planKey] || null;
}
