export type ParcelStatus =
  | "new" // synced from Shopify, no label yet
  | "labeled" // label printed and pasted, waiting at the desk
  | "handed" // assigned to a rider; picked up once he scans it (see lib/custody.ts), not out yet
  | "out" // rider scanned it, ride is live
  | "delivered"
  | "returned" // rider marked it returned, parcel on its way back
  | "received" // return checked back in at the warehouse
  | "archived"; // not delivered within 7 days, moved to Admin › Archive

export type ReturnReason =
  | "Customer not available"
  | "Phone switched off"
  | "Customer refused parcel"
  | "Wrong or incomplete address"
  | "Customer asked to reschedule";

export interface CustodyEvent {
  at: number;
  what: string;
  by: string;
  kind?: "info" | "good" | "bad";
}

export interface Attempt {
  outcome: "delivered" | "returned";
  at: number;
  reason?: ReturnReason;
  calls: number;
  distanceM: number;
  photo?: string; // data URL (small JPEG)
  otpOk?: boolean;
  manualScan: boolean;
  customerReply?: string;
  byAdmin?: string; // set when an admin recorded the outcome instead of the rider
  where?: { lat: number; lng: number; acc: number }; // rider's phone position when the outcome was marked
  note?: string;
}

/** A failed delivery try the rider chose to reattempt (kept with its proof). */
export interface Reattempt extends Omit<Attempt, "outcome"> {
  outcome: "reattempt";
  flags: string[];
}

export type ReviewDecision = "rider" | "customer" | "check";

export interface Review {
  decision: ReviewDecision;
  note: string;
  resend: boolean;
  at: number;
}

export interface Parcel {
  id: string; // Shopify order number, e.g. "#1047"
  trk: string; // QR / tracking code, e.g. "RT1047-K7"
  customer: string;
  phone: string;
  address: string;
  area: string;
  item: string;
  cod: number;
  otp: string;
  lat: number | null; // from Shopify shipping address; null when Shopify has no map pin
  lng: number | null;
  isSample?: boolean;
  shopifyOrderId?: string; // set for real Shopify orders (read-only in the app)
  shopifySync?: string; // "fulfilled" or "error: …" (written by the server)
  shopifyOutcome?: string; // "delivered", "returned" or "error: …": what Shopify was told after the ride (server)
  archivedFrom?: ParcelStatus; // status before it was archived (written by the server)
  archivedAt?: number;
  status: ParcelStatus;
  riderId?: string;
  createdAt: number;
  rideStartedAt?: number;
  manualScan?: boolean;
  calls: number[]; // timestamps of calls placed from the app on the live ride
  attempt?: Attempt;
  attempts?: Reattempt[]; // earlier failed tries the rider reattempted, oldest first
  flags: string[];
  review?: Review;
  events: CustodyEvent[];
}

export interface Rider {
  id: string;
  name: string;
  phone: string; // digits only, no +92
  bike: string;
  licence: string; // driving licence number
  licenceExpiry?: string; // yyyy-mm-dd
}

export type DepositStatus = "pending" | "confirmed" | "disputed" | "resolved";

export interface Deposit {
  id?: number; // set once saved
  riderId: string;
  amount: number; // what the warehouse counted
  at: number;
  by: string;
  requestId?: string; // one-time code from the rider's QR
  declared?: number; // what the rider said they were handing in
  status?: DepositStatus; // pending = waiting for the rider to accept or dispute
  riderNote?: string;
  confirmedAt?: number;
  resolvedBy?: string;
}

export type Role = "admin" | "warehouse" | "rider";

export interface Me {
  userId: string;
  email: string;
  role: Role;
  riderId: string | null;
  name: string;
}

export interface AppState {
  version: number;
  parcels: Parcel[];
  riders: Rider[];
  deposits: Deposit[];
  currentRiderId: string | null;
  nextOrder: number;
}
