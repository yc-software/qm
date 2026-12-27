import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import type { App } from "../src/api/app-types.ts";
import { createAndoClient } from "../src/surfaces/ando/client.ts";
import { decodeAndoId, encodeAndoId } from "../src/surfaces/ando/ids.ts";
import { createAndoInbound } from "../src/surfaces/ando/inbound.ts";
import { parseGenericChatEvent } from "../src/surfaces/generic-chat/protocol.ts";
import { onTenantLoad } from "../src/tenants/cache.ts";
import { inTenant } from "../src/tenants/claim.ts";
import { tenantLookup } from "../src/tenants/lookup.ts";
import { loadTenantSettings } from "../src/tenants/settings.ts";
import { loopbackFetch, startMcpTestServer } from "./support/mcp-test-server.ts";
import { describeTwoTenants } from "./support/two-tenants.ts";

type Json = Record<string, any>;

const WORKSPACE = "ws_01jzn7e61x3a7v9h2r7t2m3q4p";
const SENDER_KEY = "ando-sender-key-for-tests";
const QM = "wm_qm";
const CHANNEL = "conv_channel";
const DM = "conv_dm";
const SHARED = "conv_shared";
const OPEN = "conv_open";
const SHRUNK = "conv_shrunk";
const member = (id: string, display_name: string, email: string | null, workspace_role: string) => ({
  id,
  display_name,
  email,
  principal_type: id === QM ? "agent" : "user",
  workspace_role,
});
const people: Json = {
  wm_ada: member("wm_ada", "Ada", "ada@contoso.com", "owner"),
  wm_gus: member("wm_gus", "Gus", "gus@other.dev", "guest"),
  wm_eve: member("wm_eve", "Eve", "eve@contoso.com", "member"),
  [QM]: member(QM, "QM", null, "member"),
};
const chat = (conversation_id: string, name: string, kind: string, visibility: string, is_bridge = false) => ({
  conversation_id,
  name,
  kind,
  visibility,
  is_bridge,
});
const conversations: Json = {
  [CHANNEL]: chat(CHANNEL, "launch", "channel", "private"),
  [DM]: chat(DM, "Ada", "direct_message", "private"),
  [SHARED]: chat(SHARED, "partners", "channel", "private", true),
  [OPEN]: chat(OPEN, "general", "channel", "public"),
  [SHRUNK]: chat(SHRUNK, "Ada", "direct_message", "private"),
};
const message = (id: string, overrides: Json = {}) => ({
  id,
  conversation_id: CHANNEL,
  author_workspace_membership_id: "wm_ada",
  content: "what is Gus working on?",
  attachments: [{ file_id: "file_1", filename: "plan.pdf", content_type: "application/pdf", size_bytes: 12 }],
  thread_root_id: "msg_root",
  created_at: "2026-11-19T15:00:00.000Z",
  ...overrides,
});

function webhook(type: string, object: Json, delivery: Json = {}, workspace = WORKSPACE) {
  const body = JSON.stringify({
    id: `evt_${type}_${object.id ?? object.message_id}`,
    type,
    workspace_id: workspace,
    data: { object },
    delivery: { recipient_workspace_membership_id: QM, wake_reason: "direct_mention", ...delivery },
  });
  return { body, authorization: `Bearer ${SENDER_KEY}` };
}

describeTwoTenants("Ando as a generic chat host", (db) => {
  onTenantLoad(() => loadTenantSettings(db.app));
  const app = {
    tenantFor: (...key: Parameters<App["tenantFor"]>) => tenantLookup(db.app).tenantFor(...key),
  } as unknown as App;
  const bind = (tenant: string) =>
    db.owner.q("UPDATE tenants SET settings = $2 WHERE id = $1", [
      tenant,
      { ando: { workspaceId: WORKSPACE, apiKey: "ando_sk_test", senderKey: SENDER_KEY } },
    ]);

  it("turns a delivery carrying the sender key into a generic chat event from the bound workspace, and refuses the rest", async () => {
    await bind(db.tenants[0]);
    await assert.rejects(bind(db.tenants[1]), /tenants_ando_workspace/);
    const messages: Json = {
      msg_1: message("msg_1"),
      msg_dm: message("msg_dm", { conversation_id: DM, thread_root_id: null, attachments: [] }),
      msg_dm_missed: message("msg_dm_missed", { conversation_id: DM, thread_root_id: null, attachments: [] }),
      msg_own: message("msg_own", { author_workspace_membership_id: QM }),
      msg_missed: message("msg_missed", { content: "anyone there?" }),
      msg_shared: message("msg_shared", { conversation_id: SHARED }),
      msg_open: message("msg_open", { conversation_id: OPEN }),
      msg_shrunk: message("msg_shrunk", { conversation_id: SHRUNK }),
      msg_card: message("msg_card", { conversation_id: DM, author_workspace_membership_id: QM, thread_root_id: null }),
    };
    const earlier = (id: string, author: string, content: string) => ({
      id,
      author_workspace_membership_id: author,
      content,
      created_at: "2026-11-19T14:00:00.000Z",
    });
    const rosters: Record<string, string[]> = {
      [CHANNEL]: ["wm_ada", "wm_gus", QM],
      [DM]: ["wm_ada", QM],
      [SHRUNK]: ["wm_ada", QM],
      workspace: ["wm_ada", "wm_gus", "wm_eve", QM],
    };
    const dispatched: Json[] = [];
    const observations: number[] = [];
    const inbound = createAndoInbound({
      client: {
        message: async (id) => messages[id],
        readers: async (id) => ({
          conversation: conversations[id],
          members: conversations[id].is_bridge ? null : (rosters[id] ?? rosters.workspace!).map((m) => people[m]),
        }),
        directChat: async () => DM,
        card: async (id) => ({ message: messages[id], actions: new Map([["a0", "hilo_allow_once:ap_1"]]) }),
      },
      app,
      dispatch: async (event, observedAt) => (
        observations.push(observedAt),
        dispatched.push(event as Json),
        { status: 200, body: { ok: true } }
      ),
    });
    const send = async ({ body, authorization }: { body: string; authorization: string }) =>
      (await inbound.handle(authorization, body)).status;

    assert.equal(
      await send(
        webhook(
          "message.created",
          { id: "msg_1" },
          {
            superseded_message_ids: ["msg_missed"],
            thread_root: earlier("msg_root", "wm_gus", `<!workspace_membership:${QM}|QM> kickoff is Monday`),
            recent_replies: [
              earlier("msg_missed", "wm_ada", "anyone there?"),
              earlier("msg_reply", QM, "On it."),
              earlier("msg_1", "wm_ada", "what is Gus working on?"),
            ],
          },
        ),
      ),
      200,
    );
    assert.equal(
      await send(
        webhook(
          "message.created",
          { id: "msg_dm" },
          { wake_reason: "direct_message", superseded_message_ids: ["msg_dm_missed"] },
        ),
      ),
      200,
    );
    assert.equal(
      await send(
        webhook("message.reaction.created", {
          message_id: "msg_own",
          workspace_membership_id: "wm_ada",
          emoji_text: "thumbs_up",
        }),
      ),
      200,
    );
    assert.equal(await send(webhook("message.created", { id: "msg_own" })), 200);
    assert.equal(await send(webhook("message.created", { id: "msg_shared" })), 200);
    for (const id of ["msg_open", "msg_shrunk"]) assert.equal(await send(webhook("message.created", { id })), 200);
    const press = (action_id: string) =>
      webhook(
        "miniapp.action.invoked",
        { message_id: "msg_card", action_id, acting_workspace_membership_id: "wm_ada" },
        { wake_reason: "question_response" },
      );
    assert.deepEqual([await send(press("a0")), await send(press("a9"))], [200, 200]);
    assert.equal(
      await send({ ...webhook("message.created", { id: "msg_1" }), authorization: "Bearer another-key" }),
      401,
    );
    assert.equal(await send(webhook("message.created", { id: "msg_1" }, {}, "ws_other")), 401);

    assert.deepEqual(
      dispatched.map((event) => [event.type, parseGenericChatEvent(event).success]),
      [
        ["message.created", true],
        ["message.created", true],
        ["message.created", true],
        ["message.created", true],
        ["message.created", true],
        ["reaction.added", true],
        ["message.created", true],
        ["message.created", true],
        ["action.invoked", true],
      ],
    );
    assert.ok(observations[0]);
    assert.deepEqual(observations.slice(1, 3), [observations[0], observations[0]]);
    const [root, missed, inChannel, dmMissed, inDm, reacted, inOpen, inShrunk, pressed] = dispatched;
    assert.ok(root && missed && inChannel && dmMissed && inDm && reacted && inOpen && inShrunk && pressed);
    assert.deepEqual([decodeAndoId(dmMissed.message.id), dmMissed.message.backfill], ["msg_dm_missed", false]);
    assert.equal(
      parseGenericChatEvent({ ...dmMissed, message: { ...dmMissed.message, backfill: true } }).success,
      false,
    );
    assert.deepEqual(
      [decodeAndoId(root.message.id), root.thread_id, root.message.backfill, root.message.body, root.message.user.id],
      ["msg_root", null, true, "@QM kickoff is Monday", "wm_gus"],
    );
    assert.deepEqual(
      [pressed.action.id, pressed.action.user.id, pressed.chat.kind, decodeAndoId(pressed.message.id)],
      ["hilo_allow_once:ap_1", "wm_ada", "dm", "msg_card"],
    );
    assert.deepEqual(
      [inOpen.chat.kind, inOpen.chat.members.map((m: Json) => m.id), inShrunk.chat.kind],
      ["group", ["wm_ada", "wm_gus", "wm_eve", QM], "group"],
    );
    assert.deepEqual(
      [missed.message.body, missed.message.backfill, inChannel.message.backfill],
      ["anyone there?", true, false],
    );
    assert.deepEqual(
      {
        account: inChannel.account,
        chat: [inChannel.chat.id, inChannel.chat.kind, inChannel.chat.name],
        thread: decodeAndoId(inChannel.thread_id),
        message: decodeAndoId(inChannel.message.id),
        body: inChannel.message.body,
        mentions: inChannel.message.mentions_agent,
        files: inChannel.message.files.map((f: Json) => [decodeAndoId(f.id), f.name]),
      },
      {
        account: WORKSPACE,
        chat: [CHANNEL, "group", "launch"],
        thread: "msg_root",
        message: "msg_1",
        body: "what is Gus working on?",
        mentions: true,
        files: [["file_1", "plan.pdf"]],
      },
    );
    assert.deepEqual(
      inChannel.chat.members.map((m: Json) => [m.name, m.member ?? null, m.bot ?? false]),
      [
        ["Ada", true, false],
        ["Gus", false, false],
        ["QM", null, true],
      ],
    );
    assert.deepEqual(
      [inDm.chat.kind, inDm.chat.members.map((m: Json) => m.id), inDm.thread_id, inDm.message.mentions_agent],
      ["dm", ["wm_ada", QM], null, false],
    );
    assert.deepEqual(
      [reacted.reaction.name, reacted.reaction.user.id, reacted.message.app_post, reacted.message.user.bot],
      ["thumbs_up", "wm_ada", true, true],
    );
  });

  it("posts, threads, edits, reacts, uploads and shows cards through Ando with the workspace's agent key", async (t) => {
    const seen: { method: string; url: string; key: string; idempotency?: string; body: Json }[] = [];
    const asked: [string, Json][] = [];
    let definition = "";
    const coverage = { omitted_count: 0, content_truncated: false };
    const ROSTER_PAGES = 12;
    const answers: Record<string, (args: Json) => Json> = {
      list_conversations: (args) => ({
        items: args.conversation_ids[0] === DM ? [] : [conversations[args.conversation_ids[0]]],
      }),
      list_workspace_members: (args) => {
        if (args.query)
          return {
            items: Object.values(people).filter((p: Json) => p.display_name.startsWith(args.query)),
            page: { next_cursor: null },
            coverage,
          };
        const page = Number(args.cursor ?? 0);
        const next_cursor = page + 1 < ROSTER_PAGES ? String(page + 1) : null;
        return { items: [page === ROSTER_PAGES - 1 ? people.wm_ada : people[QM]], page: { next_cursor }, coverage };
      },
      send_message: (args) => ((definition = args.miniapp.release.definitionJson), { message_id: "msg_card" }),
      reply_to_message: () => ({ message_id: "msg_thread_card" }),
      get_message: (args) =>
        args.message_id === "msg_card"
          ? { data: message("msg_card"), miniapp: { release: { definitionJson: definition } } }
          : { data: message("msg_bent"), miniapp: { release: { definitionJson: "{not json" } } },
    };
    const refusal = JSON.stringify({ error: "Message not found", type: "not_found_error", code: "not_found" });
    const newerReplies = JSON.stringify({
      error: "Nothing was posted.",
      type: "conflict_error",
      reason: "newer_thread_messages",
      seen_through_message_id: "msg_latest",
    });
    const mcp = await startMcpTestServer(t, {
      tools: [...Object.keys(answers), "react_to_message", "set_typing"].map((name) => ({
        name,
        inputSchema: { type: "object" },
      })),
      call: (name, args) => {
        asked.push([name, args]);
        if (args.message_id === "msg_gone") return { isError: true, content: [{ type: "text", text: refusal }] };
        if (name === "reply_to_message" && !args.seen_through_message_id)
          return { isError: true, content: [{ type: "text", text: newerReplies }] };
        return { content: [{ type: "text", text: JSON.stringify(answers[name]?.(args) ?? {}) }] };
      },
    });
    const ando = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body: Json = raw ? JSON.parse(raw) : {};
        seen.push({
          method: req.method!,
          url: req.url!,
          key: String(req.headers["x-api-key"]),
          ...(req.headers["idempotency-key"] ? { idempotency: String(req.headers["idempotency-key"]) } : {}),
          body,
        });
        const missing = req.url === "/v1/conversation-messages/msg_gone";
        const found = {
          id: "msg_new",
          conversation_id: DM,
          download: { url: "https://files.test/plan.pdf" },
          upload: { method: "PUT", url: "https://storage.test/put", headers: { "x-held": "1" } },
          items: [{ id: "msg_latest" }],
        };
        res
          .writeHead(missing ? 404 : 200, { "content-type": "application/json" })
          .end(
            JSON.stringify(missing ? { error: { code: "not_found", message: "Message not found" } } : { data: found }),
          );
      });
    });
    await new Promise<void>((resolve) => ando.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(ando.address() as AddressInfo).port}`;
    const stored: [string, string, unknown, number][] = [];
    let clock = 1_000_000;
    const client = createAndoClient({
      apiUrl: `${origin}/v1`,
      mcpUrl: mcp.url,
      fetch: loopbackFetch,
      now: () => clock,
      storageFetch: async (url, init = {}) => {
        stored.push([String(url), String(init.method), init.headers, (init.body as Uint8Array).length]);
        return new Response(null, { status: 200 });
      },
    });
    try {
      await inTenant(db.tenants[0], async () => {
        const thread_id = encodeAndoId("msg_root");
        const message_id = encodeAndoId("msg_new");
        const posted = await client.post(WORKSPACE, {
          client_message_id: "k",
          chat_id: CHANNEL,
          thread_id,
          body: "**Done**",
        });
        assert.deepEqual(posted, { message_id });
        await client.post(WORKSPACE, {
          client_message_id: "k2",
          chat_id: CHANNEL,
          body: "Only you",
          recipient_user_id: "wm_ada",
        });
        await client.update(WORKSPACE, { chat_id: CHANNEL, message_id, body: "Edited" });
        await client.delete(WORKSPACE, { chat_id: CHANNEL, message_id });
        assert.deepEqual(await client.fileUrl!(WORKSPACE, { file_id: encodeAndoId("file_1") }), {
          url: "https://files.test/plan.pdf",
        });
        await assert.rejects(client.message("msg_gone"), /generic-chat 404: ando GET .*Message not found/);
        await client.post(WORKSPACE, {
          client_message_id: "k3",
          chat_id: CHANNEL,
          body: "@Ada the plan is attached, not @Adair's",
          files: [{ name: "plan.txt", mimetype: "text/plain", file: Buffer.from("plan") }],
        });
        await assert.rejects(client.conversation(DM), /generic-chat 404: ando: chat conv_dm is not in/);
        assert.equal((await client.readers(SHARED)).members, null);
        assert.equal((await client.readers(OPEN)).members?.length, ROSTER_PAGES);
        const reaction = { chat_id: CHANNEL, message_id, name: "eyes" };
        await client.react(WORKSPACE, reaction, { on: true, emoji: "👀" });
        await client.react(WORKSPACE, reaction, { on: false, emoji: "👀" });
        for (const typing of [true, true, false])
          await client.typing(WORKSPACE, { chat_id: CHANNEL, thread_id, typing });
        clock += 60_000;
        const card = await client.post(WORKSPACE, {
          client_message_id: "k4",
          chat_id: DM,
          body: "Approve?",
          actions: [
            { id: "hilo_allow_once:ap_1", label: "Allow once", style: "primary" },
            { id: "hilo_deny:ap_1", label: "Deny", style: "danger" },
          ],
        });
        assert.deepEqual(card, { message_id: encodeAndoId("msg_card") });
        const threadCard = await client.post(WORKSPACE, {
          client_message_id: "k5",
          chat_id: DM,
          thread_id,
          body: "Approve?",
          actions: [{ id: "hilo_allow_once:ap_2", label: "Allow once", style: "primary" }],
        });
        assert.deepEqual(threadCard, { message_id: encodeAndoId("msg_thread_card") });
        assert.deepEqual(
          [...(await client.card("msg_card")).actions],
          [
            ["a0", "hilo_allow_once:ap_1"],
            ["a1", "hilo_deny:ap_1"],
          ],
        );
        await assert.rejects(client.card("msg_gone"), /generic-chat 404: ando get_message: .*Message not found/);
        await assert.rejects(client.card("msg_bent"), /generic-chat 502: .*unexpected shape: .*it sent: \{not json/);
      });
    } finally {
      ando.close();
    }
    assert.ok(seen.every((r) => r.key === "ando_sk_test"));
    assert.ok(mcp.requests.every((r) => r.authorization === "Bearer ando_sk_test"));
    assert.deepEqual(
      seen.map((r) => [r.method, r.url, r.idempotency ?? null, r.body]),
      [
        [
          "POST",
          `/v1/conversations/${CHANNEL}/messages`,
          "k",
          { markdown_content: "**Done**", thread_root_id: "msg_root" },
        ],
        ["POST", "/v1/direct-conversations", null, { member_ids: ["wm_ada"] }],
        ["POST", `/v1/conversations/${DM}/messages`, "k2", { markdown_content: "Only you", thread_root_id: null }],
        ["PATCH", "/v1/conversation-messages/msg_new", null, { markdown_content: "Edited" }],
        ["DELETE", "/v1/conversation-messages/msg_new", null, {}],
        ["GET", "/v1/files/file_1", null, {}],
        ["GET", "/v1/conversation-messages/msg_gone", null, {}],
        ["POST", "/v1/files", "k3:file:0", { filename: "plan.txt", content_type: "text/plain", size_bytes: 4 }],
        ["POST", "/v1/files/msg_new/complete", null, {}],
        [
          "POST",
          `/v1/conversations/${CHANNEL}/messages`,
          "k3",
          {
            markdown_content: "<!workspace_membership:wm_ada|Ada> the plan is attached, not @Adair's",
            thread_root_id: null,
            file_ids: ["msg_new"],
          },
        ],
        ["GET", "/v1/conversation-messages/msg_root/replies?latest=true&limit=1", null, {}],
      ],
    );
    assert.deepEqual(stored, [["https://storage.test/put", "PUT", { "x-held": "1" }, 4]]);
    const { miniapp, ...cardPost } = asked.find(([name]) => name === "send_message")![1];
    assert.deepEqual(
      [cardPost, miniapp.release.runtime, Object.keys(JSON.parse(definition).actions)],
      [{ conversation_id: DM, markdown_content: "Approve?", idempotency_key: "k4" }, "convex-records", ["a0", "a1"]],
    );
    const rosterCalls = asked.filter(([name]) => name === "list_workspace_members").map(([, args]) => args);
    assert.deepEqual(
      [
        rosterCalls.filter((a) => a.query).map((a) => [a.conversation_id, a.query]),
        rosterCalls.filter((a) => !a.conversation_id).length,
      ],
      [
        [
          [CHANNEL, "Ada"],
          [CHANNEL, "Adair"],
        ],
        ROSTER_PAGES,
      ],
    );
    assert.deepEqual(
      asked.filter(([name]) => name === "reply_to_message").map(([, args]) => args.seen_through_message_id ?? null),
      ["msg_latest"],
    );
    assert.equal(mcp.requests.filter((r) => r.rpc === "initialize").length, asked.length - ROSTER_PAGES - 1);
    assert.deepEqual(
      asked.filter(([name]) => !["send_message", "reply_to_message", "list_workspace_members"].includes(name)),
      [
        ["list_conversations", { conversation_ids: [DM] }],
        ["list_conversations", { conversation_ids: [SHARED] }],
        ["list_conversations", { conversation_ids: [OPEN] }],
        ["react_to_message", { message_id: "msg_new", emoji: "👀" }],
        ["react_to_message", { message_id: "msg_new", emoji: "👀", remove: true }],
        ["set_typing", { conversation_id: CHANNEL, thread_root_id: "msg_root", typing: true, duration_seconds: 60 }],
        ["set_typing", { conversation_id: CHANNEL, thread_root_id: "msg_root", typing: false }],
        ["get_message", { message_id: "msg_card", include_miniapp: true }],
        ["get_message", { message_id: "msg_gone", include_miniapp: true }],
        ["get_message", { message_id: "msg_bent", include_miniapp: true }],
      ],
    );
  });
});
