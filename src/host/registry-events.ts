import { MessagePort } from "node:worker_threads";
import { requireCondition } from "../contracts/errors.js";
import { isPlainRecord } from "../contracts/json.js";
import type {
  EventConsumerBinding,
  EventConsumerService,
  EventPage,
  EventPublisher,
  EventReceipt,
  EventSourceBinding,
  EventSourceService,
  EventSourceSnapshot,
  RegistryEventServices,
} from "../extensions/events.js";
import type { RegistryStoreScope } from "./registry-store.js";
import { callHostSync } from "./sync-rpc.js";

export interface EventSourceStop {
  readonly sourceInstanceId: string;
  readonly resourceId: string;
  readonly sourceId: string;
  readonly publisherId: string;
  readonly reason: "permission_revoked";
}

/** Trusted Registry Worker transport. Only Go issues publisher identities. */
export function registryEvents(
  port: MessagePort,
  scope: () => RegistryStoreScope,
): {
  readonly services: RegistryEventServices;
  assertStop(input: EventSourceStop): void;
} {
  const publishers = new Map<
    string,
    {
      sourceInstanceId: string;
      resourceId: string;
      publisherId: string;
    }
  >();
  const base = (sourceInstanceId: string) => {
    const actual = scope();
    requireCondition(
      actual.sourceInstanceId === sourceInstanceId,
      "invalid_event_scope",
      "Event access needs this Registry's Go-issued instance.",
    );
    // A background publisher must never inherit AsyncLocalStorage's old Run.
    return {
      instanceId: actual.instanceId,
      sourceInstanceId: actual.sourceInstanceId,
    };
  };
  const source = (binding: EventSourceBinding): EventSourceService =>
    Object.freeze<EventSourceService>({
      register: async (input) => {
        binding.assertCurrent();
        const actual = base(binding.sourceInstanceId);
        const result = callHostSync(port, "events.register", {
          ...actual,
          input,
        });
        binding.assertCurrent();
        requireCondition(
          isPlainRecord(result) &&
            typeof result.sourceId === "string" &&
            result.sourceId.length > 0 &&
            result.sourceId.length <= 256 &&
            typeof result.publisherId === "string" &&
            result.publisherId.length > 0 &&
            result.publisherId.length <= 256 &&
            Number.isSafeInteger(result.acceptedThroughSequence) &&
            Number(result.acceptedThroughSequence) >= 0,
          "invalid_event_publisher",
          "Go did not return a real event publisher identity.",
        );
        const sourceId = result.sourceId,
          publisherId = result.publisherId;
        publishers.set(sourceId, {
          publisherId,
          resourceId: input.resourceId,
          sourceInstanceId: binding.sourceInstanceId,
        });
        requireCondition(
          publishers.size <= 64,
          "event_source_limit",
          "The Registry has exceeded its bounded event source identities.",
        );
        const request = (operation: string, input: unknown): unknown => {
          binding.assertCurrent();
          const current = base(binding.sourceInstanceId);
          const value = callHostSync(port, operation, {
            ...current,
            sourceId,
            publisherId,
            input,
          });
          binding.assertCurrent();
          return value;
        };
        return Object.freeze<EventPublisher>({
          sourceId,
          acceptedThroughSequence: Number(result.acceptedThroughSequence),
          authorize(target) {
            request("events.authorize", target);
          },
          async publish(event) {
            return request("events.publish", event) as EventReceipt;
          },
          async reportGap(gap) {
            return request("events.gap", gap) as EventReceipt;
          },
          async checkpoint(input) {
            request("events.checkpoint", input);
          },
        });
      },
    });
  const consumer = (binding: EventConsumerBinding): EventConsumerService => {
    const request = (operation: string, input: unknown): unknown => {
      binding.assertCurrent();
      const current = scope();
      requireCondition(
        current.runId === binding.runId,
        "invalid_event_scope",
        "Event consumption needs the original live invocation scope.",
      );
      const value = callHostSync(port, operation, {
        ...base(binding.sourceInstanceId),
        runId: binding.runId,
        input,
      });
      binding.assertCurrent();
      return value;
    };
    return Object.freeze<EventConsumerService>({
      sources: Object.freeze({
        async list() {
          return request(
            "events.sources.list",
            {},
          ) as readonly EventSourceSnapshot[];
        },
      }),
      async poll(input) {
        return request("events.poll", input) as EventPage;
      },
      async ack(input) {
        request("events.ack", input);
      },
    });
  };
  return Object.freeze({
    services: Object.freeze({ source, consumer }),
    assertStop(input: EventSourceStop): void {
      const actual = base(input.sourceInstanceId);
      const publisher = publishers.get(input.sourceId);
      requireCondition(
        input.reason === "permission_revoked" &&
          publisher &&
          publisher.sourceInstanceId === actual.sourceInstanceId &&
          publisher.publisherId === input.publisherId &&
          publisher.resourceId === input.resourceId,
        "event_source_unavailable",
        "The stop request does not own this exact producer resource.",
      );
    },
  });
}
