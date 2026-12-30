type Pc = number;
interface S {
  cred: boolean;
  once: "active" | "used" | "revoked";
  mGrant: "none" | "active" | "revoked";
  e: [Pc, Pc];
  m: Pc;
  mSawCred: boolean;
  d: Pc;
  r: Pc;
  v: Pc;
  lock: "" | "M" | "D";
  mReadPreDelete: boolean;
  revokedRun: boolean;
}

const key = (s: S) => JSON.stringify(s);

function steps(s: S, serialize: boolean): Array<[string, S]> {
  const out: Array<[string, S]> = [];
  const next = (label: string, f: (t: S) => void) => {
    const t = structuredClone(s);
    f(t);
    out.push([label, t]);
  };
  for (const i of [0, 1] as const) {
    if (s.e[i] === 0)
      next(`E${i + 1}.prepare`, (t) => {
        t.e[i] = s.once === "active" ? 1 : 3;
      });
    if (s.e[i] === 1)
      next(`E${i + 1}.commit`, (t) => {
        if (s.once === "active") {
          t.once = "used";
          t.e[i] = 2;
          if (s.v === 1) t.revokedRun = true;
        } else t.e[i] = 3;
      });
  }
  if (s.v === 0)
    next("V.revoke", (t) => {
      if (t.once === "active") t.once = "revoked";
      t.v = 1;
    });
  const free = (who: "M" | "D") => !serialize || s.lock === "" || s.lock === who;
  if (s.m === 0 && free("M"))
    next("M.readCred", (t) => {
      if (serialize) t.lock = "M";
      t.mSawCred = s.cred;
      t.mReadPreDelete = s.cred && s.d < 2;
      t.m = s.cred ? 1 : 3;
      if (!s.cred && serialize) t.lock = "";
    });
  if (s.m === 1)
    next("M.putGrant", (t) => {
      t.mGrant = "active";
      t.m = 2;
      if (serialize) t.lock = "";
    });
  if (s.d === 0 && free("D"))
    next("D.snapshotRevoke", (t) => {
      if (serialize) t.lock = "D";
      if (t.mGrant === "active") t.mGrant = "revoked";
      if (t.once === "active") t.once = "revoked";
      t.d = 1;
    });
  if (s.d === 1)
    next("D.take", (t) => {
      t.cred = false;
      t.d = 2;
      if (serialize) t.lock = "";
    });
  if (s.d === 2 && s.r === 0)
    next("R.resave", (t) => {
      t.cred = true;
      t.r = 1;
    });
  return out;
}

function violation(s: S): string | null {
  if (s.e.filter((x) => x === 2).length > 1) return "ONCE";
  if (s.revokedRun) return "REVOKED";
  if (s.d === 2 && s.cred && s.mGrant === "active" && s.mReadPreDelete) return "CLOSED";
  return null;
}

function explore(serialize: boolean) {
  const init: S = {
    cred: true,
    once: "active",
    mGrant: "none",
    e: [0, 0],
    m: 0,
    mSawCred: false,
    d: 0,
    r: 0,
    v: 0,
    lock: "",
    mReadPreDelete: false,
    revokedRun: false,
  };
  const seen = new Set<string>([key(init)]);
  const queue: Array<[S, string[]]> = [[init, []]];
  const found = new Map<string, string[]>();
  while (queue.length) {
    const [s, trace] = queue.shift()!;
    for (const [label, t] of steps(s, serialize)) {
      const tr = [...trace, label];
      const v = violation(t);
      if (v && !found.has(v)) found.set(v, tr);
      const k = key(t);
      if (!seen.has(k)) {
        seen.add(k);
        queue.push([t, tr]);
      }
    }
  }
  return { states: seen.size, found };
}

for (const serialize of [false, true]) {
  const { states, found } = explore(serialize);
  console.log(`serialize=${serialize}: ${states} states explored`);
  for (const inv of ["ONCE", "REVOKED", "CLOSED"])
    console.log(`  ${inv}: ${found.has(inv) ? `VIOLATED — ${found.get(inv)!.join(" → ")}` : "holds"}`);
}
