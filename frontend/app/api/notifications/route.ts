import { NextResponse } from "next/server";
import {
  createVerificationChallenge,
  checkRateLimit,
  authenticateNotificationRequest,
  resolveAuditSource,
  defaultSubscriptionStore,
  defaultDispatcher,
  type NotificationChannelType,
  type SubscriptionConfig,
  type StreamEventType,
  type NotificationDigestOption,
  type SubscriptionStatus,
  type StreamEvent,
} from "@/lib/notifications";

function validateChannelConfig(
  channel: NotificationChannelType,
  config: SubscriptionConfig
): string | null {
  if (channel === "webhook") {
    if (!config.webhook?.url || !config.webhook.url.startsWith("http")) {
      return "Invalid webhook URL.";
    }
  } else if (channel === "email") {
    if (!config.email?.email || !config.email.email.includes("@")) {
      return "Invalid destination email address.";
    }
  } else if (channel === "telegram") {
    if (!config.telegram?.chatId) {
      return "Invalid Telegram chatId.";
    }
  }
  return null;
}

interface UpdateBody {
  id?: string;
  subscriptionId?: string;
  address?: string;
  challengeText?: string;
  signature?: string;
  source?: string;
  channel?: NotificationChannelType;
  config?: SubscriptionConfig;
  webhookSecret?: string;
  newSecret?: string;
  secret?: string;
  eventTypes?: StreamEventType[];
  digest?: NotificationDigestOption;
  status?: SubscriptionStatus;
}

async function handleUpdate(req: Request, body: UpdateBody) {
  const id = body.id ?? body.subscriptionId;
  const address = body.address;
  const source = resolveAuditSource(req, body.source);

  if (!id || !address) {
    return NextResponse.json(
      { error: "Missing subscription id or address." },
      { status: 400 }
    );
  }

  if (!checkRateLimit(`mut:${address}`, 30, 900)) {
    return NextResponse.json(
      { error: "Too many notification update requests. Please try again later." },
      { status: 429 }
    );
  }

  const auth = authenticateNotificationRequest(req, address, body);
  if (!auth.valid) {
    if (checkRateLimit(`rej:${address}`, 20, 900)) {
      await defaultSubscriptionStore.recordRejectedAttempt({
        address,
        action: "update",
        subscriptionId: id,
        source,
        actorProofType: auth.actorProofType,
        reason: auth.reason ?? "Address verification failed.",
      });
    }
    return NextResponse.json(
      { error: `Address verification failed: ${auth.reason}` },
      { status: 401 }
    );
  }

  const rotatedSecret = body.webhookSecret ?? body.newSecret ?? body.secret;

  if (body.config !== undefined) {
    const channelToValidate = body.channel ?? (
      body.config.email ? "email" : body.config.telegram ? "telegram" : "webhook"
    );
    const isSecretOnlyWebhookPatch =
      channelToValidate === "webhook" &&
      !body.config.webhook?.url &&
      body.config.webhook?.secret !== undefined;
    if (!isSecretOnlyWebhookPatch) {
      const configError = validateChannelConfig(channelToValidate, body.config);
      if (configError) {
        return NextResponse.json({ error: configError }, { status: 400 });
      }
    }
  }

  if (rotatedSecret !== undefined && typeof rotatedSecret !== "string") {
    return NextResponse.json({ error: "Invalid webhook secret." }, { status: 400 });
  }

  if (rotatedSecret !== undefined) {
    const existingSubs = await defaultSubscriptionStore.getSubscriptionsForAddress(address);
    const targetSub = existingSubs.find((s) => s.id === id);
    if (targetSub && (body.channel ?? targetSub.channel) !== "webhook") {
      return NextResponse.json(
        { error: "Secret rotation is only supported for webhook subscriptions." },
        { status: 400 }
      );
    }
  }

  const subscription = await defaultSubscriptionStore.updateSubscription(
    id,
    address,
    {
      channel: body.channel,
      config: body.config,
      webhookSecret: rotatedSecret,
      eventTypes: body.eventTypes,
      digest: body.digest,
      status: body.status,
    },
    {
      actorProofType: auth.actorProofType,
      source,
    }
  );

  if (!subscription) {
    return NextResponse.json(
      { error: "Subscription not found or unauthorized" },
      { status: 404 }
    );
  }

  return NextResponse.json({ subscription, authToken: auth.authToken });
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const address = searchParams.get("address");

  if (!address) {
    return NextResponse.json({ error: "Missing address query parameter" }, { status: 400 });
  }

  const subscriptions = await defaultSubscriptionStore.getSubscriptionsForAddress(address);
  return NextResponse.json({ subscriptions });
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { action } = body;

    if (action === "challenge") {
      const { address } = body;
      if (!address) {
        return NextResponse.json({ error: "Missing address parameter" }, { status: 400 });
      }

      if (!checkRateLimit(address, 20, 900)) {
        return NextResponse.json(
          { error: "Too many verification requests. Please try again later." },
          { status: 429 }
        );
      }

      const challenge = createVerificationChallenge(address);
      return NextResponse.json({ challenge });
    }

    if (action === "verify") {
      const { address, challengeText, signature } = body as {
        address?: string;
        challengeText?: string;
        signature?: string;
      };
      if (!address || !challengeText || !signature) {
        return NextResponse.json(
          { error: "Missing address or signature verification data." },
          { status: 400 }
        );
      }
      if (!checkRateLimit(`mut:${address}`, 30, 900)) {
        return NextResponse.json(
          { error: "Too many verification requests. Please try again later." },
          { status: 429 }
        );
      }
      const auth = authenticateNotificationRequest(req, address, { challengeText, signature });
      if (!auth.valid) {
        return NextResponse.json(
          { error: `Address verification failed: ${auth.reason}` },
          { status: 401 }
        );
      }
      return NextResponse.json({ verified: true, authToken: auth.authToken });
    }

    if (action === "subscribe") {
      const {
        address,
        challengeText,
        signature,
        channel,
        config,
        eventTypes,
        digest,
        source: bodySource,
      } = body as {
        address: string;
        challengeText?: string;
        signature?: string;
        channel: NotificationChannelType;
        config: SubscriptionConfig;
        eventTypes: StreamEventType[];
        digest?: NotificationDigestOption;
        source?: string;
      };

      const source = resolveAuditSource(req, bodySource);

      if (!address || !channel || !config) {
        return NextResponse.json(
          { error: "Missing required subscription parameters or signature verification data." },
          { status: 400 }
        );
      }

      if (!checkRateLimit(`mut:${address}`, 30, 900)) {
        return NextResponse.json(
          { error: "Too many subscription requests. Please try again later." },
          { status: 429 }
        );
      }

      // 1. Verify ed25519 signature & unexpired challenge (or valid session token)
      const auth = authenticateNotificationRequest(req, address, { challengeText, signature });
      if (!auth.valid) {
        if (checkRateLimit(`rej:${address}`, 20, 900)) {
          await defaultSubscriptionStore.recordRejectedAttempt({
            address,
            action: "subscribe",
            source,
            actorProofType: auth.actorProofType,
            reason: auth.reason ?? "Address verification failed.",
          });
        }
        return NextResponse.json(
          { error: `Address verification failed: ${auth.reason}` },
          { status: 401 }
        );
      }

      // 2. Validate channel config
      const configError = validateChannelConfig(channel, config);
      if (configError) {
        return NextResponse.json({ error: configError }, { status: 400 });
      }

      // 3. Register subscription
      const subscription = await defaultSubscriptionStore.addSubscription(
        {
          address,
          channel,
          config,
          eventTypes: eventTypes || ["claim", "liveness", "cancel"],
          digest: digest || "instant",
        },
        {
          actorProofType: auth.actorProofType,
          source,
        }
      );

      return NextResponse.json({ subscription, authToken: auth.authToken });
    }

    if (action === "update" || action === "rotate_secret") {
      return handleUpdate(req, body);
    }

    if (action === "test_dispatch") {
      const { subscriptionId, address } = body;
      const subs = await defaultSubscriptionStore.getSubscriptionsForAddress(address);
      const sub = subs.find((s) => s.id === subscriptionId);

      if (!sub) {
        return NextResponse.json({ error: "Subscription not found." }, { status: 404 });
      }

      const testEvent: StreamEvent = {
        id: `evt_test_${Date.now()}`,
        type: "claim",
        address,
        timestamp: Math.floor(Date.now() / 1000),
        payload: {
          streamId: "demo-test",
          sender: address,
          recipient: address,
          token: "CAS3...DEMO",
          deposit: "10000000",
          amount: "500000",
          reason: "Manual test event dispatch verification",
        },
      };

      const result = await defaultDispatcher.dispatchStreamEvent(testEvent);
      return NextResponse.json({ result });
    }

    return NextResponse.json({ error: "Invalid action." }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PATCH(req: Request) {
  try {
    const body = (await req.json()) as UpdateBody;
    return handleUpdate(req, body);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const address = searchParams.get("address");
    const source = resolveAuditSource(req);

    if (!id || !address) {
      return NextResponse.json(
        { error: "Missing id or address query parameter" },
        { status: 400 }
      );
    }

    if (!checkRateLimit(`mut:${address}`, 30, 900)) {
      return NextResponse.json(
        { error: "Too many delete requests. Please try again later." },
        { status: 429 }
      );
    }

    const auth = authenticateNotificationRequest(req, address);
    if (!auth.valid) {
      if (checkRateLimit(`rej:${address}`, 20, 900)) {
        await defaultSubscriptionStore.recordRejectedAttempt({
          address,
          action: "unsubscribe",
          subscriptionId: id,
          source,
          actorProofType: auth.actorProofType,
          reason: auth.reason ?? "Address verification failed.",
        });
      }
      return NextResponse.json(
        { error: `Address verification failed: ${auth.reason}` },
        { status: 401 }
      );
    }

    const removed = await defaultSubscriptionStore.removeSubscription(id, address, {
      actorProofType: auth.actorProofType,
      source,
    });
    if (!removed) {
      return NextResponse.json(
        { error: "Subscription not found or unauthorized" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Internal error" },
      { status: 500 }
    );
  }
}
