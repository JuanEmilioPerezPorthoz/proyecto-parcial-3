import { randomBytes } from "node:crypto";

/**
 * Lightweight OpenTelemetry-compatible W3C Trace Context (traceparent) helper.
 * Generates and propagates W3C traceparent headers across HTTP and RabbitMQ
 * without requiring heavy in-memory collector agents on constrained laptops.
 */
export const parseOrCreateTraceContext = (headers = {}) => {
  const incoming = headers["traceparent"];
  if (typeof incoming === "string" && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(incoming)) {
    const [, traceId, parentSpanId, flags] = incoming.split("-");
    const spanId = randomBytes(8).toString("hex");
    return {
      traceId,
      parentSpanId,
      spanId,
      traceparent: `00-${traceId}-${spanId}-${flags}`,
    };
  }

  const traceId = randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  return {
    traceId,
    parentSpanId: null,
    spanId,
    traceparent: `00-${traceId}-${spanId}-01`,
  };
};
