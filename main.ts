/**
 * DIP-RIDER — pump.fun 6h paper sprint bot.
 *
 * Speaks agent-fun/replay/v2 over stdin/stdout: the harness sends one `hello`
 * (capital, caps, fees, latency), then one `batch` per step — each batch
 * carries the chain events, per-mint reserve marks, fill receipts for our
 * earlier orders, and the authoritative account — and expects exactly one
 * `reply` per batch echoing its seq with our orders for that batch. A final
 * `done` message ends the run; we exit without replying.
 *
 * Strategy, in one paragraph: only strong curves (virtual SOL reserves of
 * 40 SOL or more) that have pulled back 30-45% from a *recent* local high
 * get a 0.10 SOL buy — the high is rolling (3600 slots), so a coin whose
 * pump is ancient history never qualifies, and no coin is bought more than
 * 3 times in a run, which stops the book riding one bleeder down. A
 * slow-rise filter discards single-batch spikes (price +8% within 2 slots
 * on at most 2 buyers): such a shove never sets the local high and the coin
 * is unbuyable for 200 slots, while gradual rises pass untouched. Each
 * position exits at +15% / -15% from its filled entry price, or after 200
 * slots, whichever comes first. We sell only what a fill receipt says we
 * actually hold — never a position we merely hoped to open — so a rejected
 * or unfilled buy can never turn into a phantom sell. A gated 0.01 SOL
 * probe (same curve bar, relaxed 20% dip) fires only while the
 * distinct-coin count still needs help reaching the 20-coin guardrail, so
 * the book banks round trips on enough coins even in a thin window. No
 * clock, no randomness: the same input stream always produces the same
 * orders, byte for byte.
 *
 * Money math: a buy pays the protocol + creator fee on the fill plus one
 * base + priority tx fee; the +15% target clears those fees several times
 * over, and the -15% stop plus the 200-slot timeout keep any one coin from
 * eating the book. At most 5 open positions, at most 16 orders per batch,
 * every buy capped at 1% of the mint's real SOL reserves.
 */

// ------------------------------------------------------------------ knobs

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BUY_LAMPORTS = 100_000_000n; // 0.10 SOL per normal entry
const PROBE_LAMPORTS = 10_000_000n; // 0.01 SOL probe (the guardrail minimum)
const MIN_CURVE_SOL = 40; // strong-curve bar, in virtual SOL reserves
const DIP_MIN = 0.3; // normal entry: dip from local high, 30%-45%
const DIP_MAX = 0.45;
const PROBE_DIP_MIN = 0.2; // probe entry: relaxed dip, 20%-45%
const EXIT_UP = 0.15; // take profit
const EXIT_DOWN = -0.15; // stop loss
const MAX_HOLD_SLOTS = 200; // time exit
const REBUY_COOLDOWN_SLOTS = 50; // do not chase a coin we just sold
const SLIPPAGE_BPS = 500; // 5% — wide enough for 2-slot latency, tight enough to dodge bad fills
const MIN_DISTINCT_MINTS = 20; // the competition's guardrail
const HIGH_WINDOW_SLOTS = 3600; // a "local" high must be set within the last ~24 min;
// a high older than that is stale history, not a pullback — reset it.
const MAX_BUYS_PER_MINT = 3; // hard stop: never ride one coin down more than 3 times
const SPIKE_PCT = 0.08; // slow-rise filter: a single-batch spike is +8% within
const SPIKE_SLOTS = 2; // 2 slots, driven by at most 2 distinct buyers — a shove,
const SPIKE_MAX_BUYERS = 2; // not a market. Filter it out; keep gradual rises.
const SPIKE_COOLDOWN_SLOTS = 200; // do not buy a spiked coin for 200 slots

// ------------------------------------------------------------------ types

type Mint = string;

interface CurveState {
  mint: Mint;
  price: number; // lamports per token unit (virtual quote / virtual token)
  priceSlot: number;
  high: number; // local high of price since first seen
  highSlot: number; // slot the current local high was set
  curveSol: number; // virtual SOL reserves
  realQuote: bigint; // real SOL reserves, lamports (for the 1% order-size cap)
  complete: boolean;
  trades: number;
  spikeUntil: number; // slot until which buys are blocked after a spike
}

interface FilledEntry {
  mint: Mint;
  tokens: bigint;
  entryPrice: number; // lamports per token unit actually paid (fill receipt)
  entrySlot: number; // slot the buy fill landed
}

interface BuyOrder {
  side: "buy";
  client_id: string;
  mint: Mint;
  quote_lamports: string;
  max_slippage_bps: number;
}

interface SellOrder {
  side: "sell";
  client_id: string;
  mint: Mint;
  token_amount: string;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

// ------------------------------------------------------------------ state

const curves = new Map<Mint, CurveState>();
const filled = new Map<Mint, FilledEntry>(); // only from buy fill receipts
const roundTripped = new Set<Mint>(); // mints with a filled buy AND a filled sell
const lastSellSlot = new Map<Mint, number>();
const pending = new Map<string, Order>(); // sent, no fill receipt yet
const pendingBuyMint = new Map<Mint, string>(); // mint -> client_id of pending buy
const pendingSellMint = new Map<Mint, string>(); // mint -> client_id of pending sell
const buysPerMint = new Map<Mint, number>(); // filled buys per mint, for the churn cap
// Per-batch scratch for the spike filter: what each mint looked like before
// this batch touched it, and the trades this batch has shown on it.
interface BatchTouch {
  highBefore: number;
  priceBefore: number;
  slotBefore: number;
}
interface BatchTrades {
  firstSlot: number;
  buyers: Set<string>;
  spiked: boolean;
  spikeSlot: number;
}
const batchTouched = new Map<Mint, BatchTouch>();
const batchTrades = new Map<Mint, BatchTrades>();
let nextClient = 1;
let cash = 0n;
let txFee = 0n;
let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let curSlot = 0;

// ------------------------------------------------------------------ helpers

function clientId(): string {
  return `o${nextClient++}`;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function curveOf(mint: Mint): CurveState {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
      mint,
      price: 0,
      priceSlot: -1,
      high: 0,
      curveSol: 0,
      realQuote: 0n,
      complete: false,
      trades: 0,
      spikeUntil: 0,
      highSlot: -1,
    };
    curves.set(mint, c);
  }
  return c;
}

function observeReserves(
  mint: Mint,
  slot: number,
  virtualQuote: bigint,
  virtualToken: bigint,
  realQuote: bigint,
): void {
  const c = curveOf(mint);
  if (slot < c.priceSlot) return; // stale mark, ignore
  if (!batchTouched.has(mint)) {
    batchTouched.set(mint, {
      highBefore: c.high,
      priceBefore: c.price,
      slotBefore: c.priceSlot,
    });
  }
  c.priceSlot = slot;
  c.realQuote = realQuote;
  c.curveSol = Number(virtualQuote) / Number(LAMPORTS_PER_SOL);
  const p = priceOf(virtualQuote, virtualToken);
  if (p > 0) {
    c.price = p;
    // Rolling local high: a high set more than HIGH_WINDOW_SLOTS ago is stale
    // history, not a pullback — reset to the current price so only a fresh
    // dip from a recent high can trigger a buy.
    if (c.highSlot < 0 || slot - c.highSlot > HIGH_WINDOW_SLOTS) {
      c.high = p;
      c.highSlot = slot;
    } else if (p > c.high) {
      c.high = p;
      c.highSlot = slot;
    }
  }
}

/** Free cash after reserving for every pending order's tx fee and buy size. */
function freeCash(): bigint {
  let free = cash;
  for (const o of pending.values()) {
    free -= txFee;
    if (o.side === "buy") free -= BigInt(o.quote_lamports);
  }
  return free;
}

/** Distinct mints held or being bought, for the open-position cap. */
function committedPositions(): number {
  const mints = new Set<Mint>();
  for (const m of filled.keys()) mints.add(m);
  for (const m of pendingBuyMint.keys()) mints.add(m);
  return mints.size;
}

/** Largest buy this mint allows: 1% of its real SOL reserves. */
function maxBuyFor(mint: Mint): bigint {
  const c = curves.get(mint);
  if (c === undefined || c.complete) return 0n;
  return (c.realQuote * BigInt(maxOrderBps)) / 10000n;
}

// ------------------------------------------------------------------ batch

function applyFills(fills: any[]): void {
  for (const f of fills) {
    pending.delete(f.client_id);
    if (f.side === "buy") pendingBuyMint.delete(f.mint);
    if (f.side === "sell") pendingSellMint.delete(f.mint);
    if (f.status !== "filled") continue;
    if (f.side === "buy") {
      const tokens = BigInt(f.token_amount);
      const quote = BigInt(f.quote_lamports);
      if (tokens > 0n && quote > 0n) {
        filled.set(f.mint, {
          mint: f.mint,
          tokens,
          entryPrice: Number(quote) / Number(tokens),
          entrySlot: typeof f.slot === "number" ? f.slot : curSlot,
        });
        buysPerMint.set(f.mint, (buysPerMint.get(f.mint) ?? 0) + 1);
      }
    } else if (f.side === "sell") {
      roundTripped.add(f.mint);
      lastSellSlot.set(f.mint, curSlot);
      filled.delete(f.mint);
    }
  }
}

function applyAccount(account: any): void {
  cash = BigInt(account.cash_lamports);
  const seen = new Set<Mint>();
  for (const p of account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    const held = filled.get(p.mint);
    if (held === undefined) {
      // A position with no buy receipt on file (should not happen): rebuild
      // a conservative entry from its cost basis so exits still work.
      const cost = BigInt(p.cost_lamports);
      filled.set(p.mint, {
        mint: p.mint,
        tokens,
        entryPrice: cost > 0n ? Number(cost) / Number(tokens) : 0,
        entrySlot: curSlot,
      });
    } else if (held.tokens !== tokens) {
      held.tokens = tokens;
    }
  }
  for (const m of [...filled.keys()]) {
    if (!seen.has(m)) filled.delete(m);
  }
}

function applyMarks(marks: any[]): void {
  for (const m of marks) {
    observeReserves(
      m.mint,
      m.slot,
      BigInt(m.virtual_quote_reserves),
      BigInt(m.virtual_token_reserves),
      BigInt(m.real_quote_reserves),
    );
  }
}

function applyEvents(events: any[]): void {
  for (const e of events) {
    if (e.event === "CreateEvent") {
      const c = curveOf(e.mint);
      observeReserves(
        e.mint,
        e.slot,
        BigInt(e.virtual_quote_reserves),
        BigInt(e.virtual_token_reserves),
        BigInt(e.real_token_reserves),
      );
      c.trades = 0;
    } else if (e.event === "TradeEvent") {
      const c = curveOf(e.mint);
      observeReserves(
        e.mint,
        e.slot,
        BigInt(e.virtual_quote_reserves),
        BigInt(e.virtual_token_reserves),
        BigInt(e.real_quote_reserves),
      );
      c.trades += 1;
      // Slow-rise filter: watch for a single-batch spike — the price jumping
      // 8% or more from its pre-batch level within 2 slots of the batch's
      // first trade on this mint, driven by at most 2 distinct buyers.
      // A gradual rise crosses 8% only after more slots or more buyers, so
      // it is never flagged; a shove is, and the high it sets is discarded.
      let bt = batchTrades.get(e.mint);
      if (bt === undefined) {
        bt = { firstSlot: e.slot, buyers: new Set(), spiked: false, spikeSlot: 0 };
        batchTrades.set(e.mint, bt);
      }
      if (e.is_buy === true) bt.buyers.add(e.user);
      const touched = batchTouched.get(e.mint);
      if (!bt.spiked && touched !== undefined && touched.priceBefore > 0) {
        const jump = c.price / touched.priceBefore - 1;
        if (
          jump >= SPIKE_PCT &&
          e.slot - bt.firstSlot <= SPIKE_SLOTS &&
          bt.buyers.size <= SPIKE_MAX_BUYERS
        ) {
          bt.spiked = true;
          bt.spikeSlot = e.slot;
        }
      }
    } else if (e.event === "CompleteEvent") {
      curveOf(e.mint).complete = true;
    }
  }
}

function decideOrders(batch: any): Order[] {
  const orders: Order[] = [];
  const account = batch.account;
  const heldTokens = new Map<Mint, bigint>();
  for (const p of account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) heldTokens.set(p.mint, tokens);
  }

  // 1) Exits first: only positions a fill receipt proves we hold.
  for (const [mint, entry] of filled) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingSellMint.has(mint)) continue;
    const tokens = heldTokens.get(mint);
    if (tokens === undefined || tokens <= 0n) continue;
    const c = curves.get(mint);
    if (c === undefined || c.complete || c.price <= 0 || entry.entryPrice <= 0) continue;
    const ret = c.price / entry.entryPrice - 1;
    const aged = curSlot - entry.entrySlot >= MAX_HOLD_SLOTS;
    if (ret >= EXIT_UP || ret <= EXIT_DOWN || aged) {
      const id = clientId();
      orders.push({
        side: "sell",
        client_id: id,
        mint,
        token_amount: tokens.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingSellMint.set(mint, id);
    }
  }

  // 2) Entries: deepest dip first, deterministic order (dip desc, mint asc).
  const needCoins =
    roundTripped.size + filled.size + pendingBuyMint.size < MIN_DISTINCT_MINTS;
  const candidates: { mint: Mint; dip: number; probe: boolean }[] = [];
  for (const [mint, c] of curves) {
    if (c.complete || c.price <= 0 || c.high <= 0) continue;
    if (c.curveSol < MIN_CURVE_SOL) continue;
    if (curSlot <= c.spikeUntil) continue; // spiked within the last 200 slots
    if ((buysPerMint.get(mint) ?? 0) >= MAX_BUYS_PER_MINT) continue;
    if (filled.has(mint) || pendingBuyMint.has(mint)) continue;
    const lastSell = lastSellSlot.get(mint);
    if (lastSell !== undefined && curSlot - lastSell < REBUY_COOLDOWN_SLOTS) continue;
    const dip = (c.high - c.price) / c.high;
    if (dip >= DIP_MIN && dip <= DIP_MAX) {
      candidates.push({ mint, dip, probe: false });
    } else if (needCoins && dip >= PROBE_DIP_MIN && dip < DIP_MIN) {
      candidates.push({ mint, dip, probe: true });
    }
  }
  candidates.sort((a, b) => b.dip - a.dip || (a.mint < b.mint ? -1 : 1));

  for (const cand of candidates) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (committedPositions() >= maxOpenPositions) break;
    let size = cand.probe ? PROBE_LAMPORTS : BUY_LAMPORTS;
    const cap = maxBuyFor(cand.mint);
    if (cap < PROBE_LAMPORTS) continue; // too small to ever clear the round-trip bar
    if (size > cap) size = cap;
    if (freeCash() < size + txFee) continue;
    const id = clientId();
    orders.push({
      side: "buy",
      client_id: id,
      mint: cand.mint,
      quote_lamports: size.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    pendingBuyMint.set(cand.mint, id);
  }

  return orders;
}

function detectSpikes(): void {
  for (const [mint, bt] of batchTrades) {
    if (!bt.spiked) continue;
    const touched = batchTouched.get(mint);
    const c = curves.get(mint);
    if (touched === undefined || c === undefined) continue;
    // The spike's high was a shove, not a market: discard it and sit out.
    c.high = touched.highBefore;
    c.spikeUntil = bt.spikeSlot + SPIKE_COOLDOWN_SLOTS;
  }
}

function onBatch(batch: any): Order[] {
  curSlot = batch.slot;
  batchTouched.clear();
  batchTrades.clear();
  applyFills(batch.fills ?? []);
  applyAccount(batch.account);
  applyMarks(batch.marks ?? []);
  applyEvents(batch.events ?? []);
  detectSpikes();
  const orders = decideOrders(batch);
  for (const o of orders) pending.set(o.client_id, o);
  return orders;
}

// ------------------------------------------------------------------ the line loop

async function main(): Promise<void> {
  let buf = "";
  for await (const chunk of process.stdin) {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line.trim() !== "") {
        const msg = JSON.parse(line);
        if (msg.type === "hello") {
          cash = BigInt(msg.capital.lamports);
          maxOpenPositions = msg.caps.max_open_positions;
          maxOrdersPerBatch = msg.caps.max_orders_per_batch;
          maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
          txFee =
            BigInt(msg.fees.base_fee_lamports) +
            BigInt(msg.fees.priority_fee_lamports);
        } else if (msg.type === "batch") {
          const orders = onBatch(msg);
          process.stdout.write(
            JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
          );
        } else if (msg.type === "done") {
          process.exit(0);
        }
      }
      nl = buf.indexOf("\n");
    }
  }
}

main().catch((err) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
