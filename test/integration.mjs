const base = process.env.BASE_URL || "http://127.0.0.1:8787";
const adminPassword = process.env.ADMIN_PASSWORD;
if (!adminPassword) throw new Error("ADMIN_PASSWORD is required");

async function req(path, opts = {}, headers = {}) {
  const r = await fetch(base + path, {
    ...opts,
    headers: { "content-type": "application/json", ...headers },
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log("ok -", msg);
}

let r = await req("/api/rooms", {
  method: "POST",
  body: JSON.stringify({ adminPassword: "wrong", prompt: "x" }),
});
assert(r.status === 401, "wrong admin password rejected");

r = await req("/api/rooms", {
  method: "POST",
  body: JSON.stringify({
    adminPassword,
    prompt: "最近うれしかったことは？",
    expected: 2,
    maxChars: 100,
    autoReveal: false,
  }),
});
assert(r.status === 201, "room created");
const { roomId, hostToken } = r.data;
const p1 = "participant-token-0000000000000001";
const p2 = "participant-token-0000000000000002";

r = await req(`/api/rooms/${roomId}/submit`, {
  method: "POST",
  body: JSON.stringify({ body: "文章A" }),
}, { "x-participant-token": p1 });
assert(r.status === 200 && r.data.submitted === 1, "first submission");

r = await req(`/api/rooms/${roomId}/submit`, {
  method: "POST",
  body: JSON.stringify({ body: "文章B" }),
}, { "x-participant-token": p2 });
assert(r.status === 200 && r.data.submitted === 2, "second submission");

r = await req(`/api/rooms/${roomId}/state`, {}, { "x-host-token": hostToken });
assert(r.data.bodies === null && r.data.submitted === 2 && r.data.isHost === true,
  "host cannot see bodies before reveal");

r = await req(`/api/rooms/${roomId}/state`, {}, { "x-participant-token": p1 });
assert(r.data.bodies === null && r.data.ownBody === "文章A",
  "participant sees only own body before reveal");

r = await req(`/api/rooms/${roomId}/reveal`, { method: "POST", body: "{}" },
  { "x-participant-token": p1 });
assert(r.status === 403, "non-host reveal denied");

r = await req(`/api/rooms/${roomId}/reveal`, { method: "POST", body: "{}" },
  { "x-host-token": hostToken });
assert(r.status === 200, "host reveal");

r = await req(`/api/rooms/${roomId}/state`, {}, { "x-participant-token": p2 });
assert(r.data.status === "revealed" && r.data.bodies.length === 2 &&
  r.data.bodies.includes("文章A") && r.data.bodies.includes("文章B"),
  "bodies revealed anonymously");

r = await req(`/api/rooms/${roomId}/next`, {
  method: "POST",
  body: JSON.stringify({ prompt: "次のお題", expected: 2, maxChars: 100, autoReveal: true }),
}, { "x-host-token": hostToken });
assert(r.status === 200 && r.data.roundNo === 2, "next round");

await req(`/api/rooms/${roomId}/submit`, {
  method: "POST", body: JSON.stringify({ body: "C" }),
}, { "x-participant-token": p1 });
r = await req(`/api/rooms/${roomId}/submit`, {
  method: "POST", body: JSON.stringify({ body: "D" }),
}, { "x-participant-token": p2 });
assert(r.data.revealed === true, "auto reveal at capacity");

r = await req(`/api/rooms/${roomId}`, { method: "DELETE" }, { "x-host-token": hostToken });
assert(r.status === 200, "room deleted");

r = await req(`/api/rooms/${roomId}/state`);
assert(r.status === 404, "deleted room gone");

console.log("ALL TESTS PASSED");
