-- Rider Trace update 8: tell Shopify when a parcel is delivered or returned.
-- Supabase › SQL Editor › New query › paste ALL of this › Run. Safe to run more than once.
--   shopify_outcome: null (not sent yet), 'delivered' (marked paid + shipment delivered),
--                    'returned' (tagged rider_returned with a note), or 'error: …'

alter table public.parcels add column if not exists shopify_outcome    text;
alter table public.parcels add column if not exists shopify_outcome_at timestamptz;
