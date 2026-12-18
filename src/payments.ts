/**
 * Dual-rail x402 v2 paywall: USDC on Base (EVM) *and* USDC on Solana (SVM).
 *
 * Every paid route answers an unpaid request with a single 402 that advertises
 * BOTH rails in `accepts`, as the x402 v2 `PaymentRequired` object in the
 * `PAYMENT-REQUIRED` header (base64) and as the JSON body. The client picks
 * whichever rail its wallet supports: an EVM agent (`@x402/fetch` +
 * `ExactEvmScheme`) signs the EIP-3009 authorization, a Solana agent (or the
 * @three-ws/x402-payment-modal in a browser, which drives Phantom) signs an SPL
 * transferChecked. Neither rail is privileged.
 *
 * The payment arrives in `PAYMENT-SIGNATURE`. It is verified with the
 * facilitator, the route runs, and the payment is settled only if the route
 * answered below 400, so a buyer is never charged for a validation error, an
 * unknown link or a refused token mint. The receipt goes back in
 * `PAYMENT-RESPONSE`. This server never holds a private key and never pays gas.
 *
 * One facilitator settles both rails (`FACILITATOR_URL`; unset, x402.org on
 * testnets and PayAI on mainnet). The Solana fee payer comes from the
 * facilitator's `/supported` list. A rail that is unconfigured, or that the
 * facilitator cannot settle, is left out of `accepts` and logged; the service
 * still runs on the remaining rail.
 *
 * The protocol details live in `./x402.ts`, built on the official `@x402/*` packages.
 */
import { decodePaymentSignatureHeader } from "@x402/core/http";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { RouteSchema } from "./schemas.js";
import * as x402 from "./x402.js";

export { DEFAULT_EVM_PAY_TO, DEFAULT_SOLANA_PAY_TO } from "./x402.js";

/** Seconds a signed payment stays valid. */
const MAX_TIMEOUT_SECONDS = 60;

/**
 * One paid route: what it costs, what it is, and (for discovery) how to call
 * it. `outputSchema` is published in every 402 as the x402 v2 Bazaar discovery
 * extension (`extensions.bazaar`) so agents (and x402scan) can read the
 * invocation contract straight off the challenge; supply it from
 * `ROUTE_SCHEMAS` in `./schemas.js`.
 */
export type RouteSpec = { price: string; description: string; outputSchema?: RouteSchema };

export type RoutePrices = Record<string, RouteSpec>;

/** Human-readable summary for the startup banner. */
export function railSummary(): string[] {
  const lines: string[] = [];
  const configured = x402.configuredRailList();
  const evm = configured.find((r) => r.rail === "evm");
  const sol = configured.find((r) => r.rail === "solana");
  lines.push(
    evm
      ? `  rail evm     ${evm.network.padEnd(40)} USDC → ${evm.payTo}`
      : "  rail evm     disabled — PAY_TO_ADDRESS is not a 0x address",
  );
  lines.push(
    sol
      ? `  rail solana  ${sol.network.padEnd(40)} USDC → ${sol.payTo}`
      : "  rail solana  disabled — SOLANA_PAY_TO_ADDRESS is not a base58 address",
  );
  lines.push(`  facilitator  ${x402.facilitatorUrl()} (both rails)`);
  if (x402.usingDefaultPayTo()) {
    lines.push("  note: using suite default payTo — set PAY_TO_ADDRESS / SOLANA_PAY_TO_ADDRESS to receive funds yourself");
  }
  return lines;
}

/** Build the `accepts` array advertised in a 402 (one `exact` USDC entry per active rail). */
export function buildAccepts(price: string): Promise<x402.PaymentRequirements[]> {
  return x402.buildAccepts({ price, maxTimeoutSeconds: MAX_TIMEOUT_SECONDS });
}

/**
 * Read the client's payment. On top of `x402.readPayment` (`PAYMENT-SIGNATURE`),
 * this accepts one hybrid: @three-ws/x402-payment-modal 1.2.x, which drives the
 * demo page at `GET /`, signs a full x402 v2 `PaymentPayload` but still sends it
 * in the old `X-PAYMENT` header. A v2 payload is accepted from that header; a v1
 * payload there still gets the upgrade error. `viaXPayment` tells the paywall to
 * mirror the receipt into `X-PAYMENT-RESPONSE`, the header that modal reads.
 */
function readPaymentCompat(req: Request): x402.ReadPaymentResult & { viaXPayment?: boolean } {
  const result = x402.readPayment(req);
  const legacy = req.header("x-payment");
  if (result.status !== "invalid" || req.header("payment-signature") || !legacy) return result;
  try {
    const payload = decodePaymentSignatureHeader(legacy);
    if (payload?.x402Version === x402.X402_VERSION && payload.accepted && payload.payload) {
      return { status: "ok", payload, viaXPayment: true };
    }
  } catch {
    // not base64 JSON: fall through to the upgrade error
  }
  return result;
}

/** Absolute URL of the request, used as the x402 `resource` identifier. */
function resourceUrl(req: Request): string {
  const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "http";
  return `${proto}://${req.get("host")}${req.baseUrl}${req.path}`;
}

function matchRoute(prices: RoutePrices, req: Request): RouteSpec | undefined {
  const path = req.baseUrl + req.path;
  for (const [pattern, cfg] of Object.entries(prices)) {
    const [verb, rawPath] = pattern.split(/\s+/);
    if (verb !== "*" && verb.toUpperCase() !== req.method.toUpperCase()) continue;
    const rx = new RegExp(`^${rawPath.replace(/\*/g, "[^/]+").replace(/\//g, "\\/")}\\/?$`);
    if (rx.test(path)) return cfg;
  }
  return undefined;
}

/**
 * Express middleware. `prices` maps `"<VERB> /path"` (with `*` wildcards for
 * path params) to a price string and a human description.
 */
export function paywall(prices: RoutePrices): RequestHandler {
  if (x402.configuredRailList().length === 0) {
    console.error("[x402] no payment rail is configured — every paid route will return 402 forever");
  }

  return async function paywallMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
    const route = matchRoute(prices, req);
    if (!route) {
      next();
      return;
    }
    // Let browser clients read the challenge and the receipt.
    res.setHeader("Access-Control-Expose-Headers", [...x402.X402_CORS.exposeHeaders, "X-PAYMENT-RESPONSE"].join(", "));

    const resource: x402.ResourceDescription = {
      url: resourceUrl(req),
      description: route.description,
      mimeType: "application/json",
    };

    let accepts: x402.PaymentRequirements[];
    try {
      accepts = await buildAccepts(route.price);
    } catch (e) {
      res.status(503).json({ error: "facilitator_unavailable", message: (e as Error).message });
      return;
    }
    if (accepts.length === 0) {
      res.status(503).json({ error: "no_payment_rail_configured" });
      return;
    }

    const extensions = x402.bazaarExtension(route.outputSchema);
    const challenge = async (error: string) =>
      x402.sendPaymentRequired(res, await x402.paymentRequired(accepts, resource, error, extensions));

    // 1. Read the PAYMENT-SIGNATURE header (a v1 X-PAYMENT gets an upgrade error).
    const payment = readPaymentCompat(req);
    if (payment.status === "none") {
      return challenge("Payment required — pay in USDC on Base or Solana; your client picks the rail.");
    }
    if (payment.status === "invalid") return challenge(payment.error);

    // 2. Match it back to one of the rails we actually offered.
    const requirement = x402.matchRequirement(accepts, payment.payload);
    if (!requirement) {
      return challenge(
        `PAYMENT-SIGNATURE does not match any offered payment requirement (network ${payment.payload.accepted.network})`,
      );
    }

    // 3. Verify, run the route, settle only if it answered below 400.
    try {
      const verification = await x402.verifyPayment(payment.payload, requirement);
      if (!verification.isValid) {
        return challenge(`Payment rejected: ${verification.invalidReason ?? "unknown reason"}`);
      }
      // 4. The receipt (PAYMENT-RESPONSE) goes back with the artifact in the very same response.
      x402.settleOnSuccess(res, payment.payload, requirement, {
        onSettled: () => {
          if (payment.viaXPayment) res.setHeader("X-PAYMENT-RESPONSE", String(res.getHeader("PAYMENT-RESPONSE")));
        },
      });
      next();
    } catch (e) {
      return challenge(`Facilitator error: ${(e as Error).message}`);
    }
  };
}
