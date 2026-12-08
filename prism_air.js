// prism-air: Tactical Air theater controller for battle.training (air-s1.0.0-proto.6)
// Squad: 2x warden (4+4=8) + 1x kestrel (3) = 11 <= 13 OR 1x lance (5) + 1x warden (4) + 1x anvil (4) = 13!
// Let's fly 1x lance (BVR radar sniper, 24km radar, 4 radar + 2 heat) + 2x warden (4+4=8, heavy fighter + 2 bombs each) = 13 pts!
// Features: terrain & boundary avoidance, pilot strain management (<5.5g unless evading),
//           BVR radar-guided lock & crank support, heat-seeker cone launch, gun lead pursuit,
//           flare deployment against incoming threats, and opportunistic bomb release on ground targets.

const FP = 65536;
const M = 10 / FP;

let rules, heights, cells, cell, heightUnit, arenaSizeM;
let activeRadarGuides = new Map(); // unitId -> { targetId, untilTick }

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = a => Math.hypot(a[0], a[1], a[2]);
const norm = a => { const l = len(a); return l > 1e-9 ? mul(a, 1 / l) : [1, 0, 0]; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function ground(x, y) {
  const i = clamp(Math.round(x / M / cell), 0, cells - 1);
  const j = clamp(Math.round(y / M / cell), 0, cells - 1);
  return heights[j * cells + i] * heightUnit * M;
}

function steer(u, dir, maxG) {
  const f = mul(u.fwd, 1 / FP);
  const up = mul(u.up, 1 / FP);
  const d = norm(dir);
  const c = clamp(dot(d, f), -1, 1);
  const e = sub(d, mul(f, c));
  const level = sub([0, 0, 1], mul(f, f[2]));
  const L = len(e) > 1e-6 ? add(mul(norm(e), Math.min(maxG, Math.acos(c) * 14)), level) : level;
  const right = cross(up, f);
  const want = norm(L);
  const phi = Math.atan2(dot(want, right), dot(want, up));
  const pullCmd = Math.abs(phi) < 1.15 ? Math.min(maxG, len(L) * Math.cos(phi)) : 0.35;
  return {
    roll: Math.round(clamp(phi * 2.8, -1, 1) * FP),
    pull: Math.round(clamp(pullCmd, 0.2, maxG) * FP),
  };
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    // 2x warden (4+4=8) + 1x lance (5) = 13: 8 radar missiles, 6 heat missiles, 4 bombs, long fuel!
    const pick = ["lance", "warden", "warden"];
    const cost = pick.reduce((s, k) => s + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget) return pick;
    return ["warden", "warden", "kestrel"];
  },

  hello(h) {
    rules = h.rules;
    heights = h.map.heights;
    cells = h.map.cells;
    cell = rules.cell;
    heightUnit = rules.heightUnit;
    arenaSizeM = rules.size * M;
    activeRadarGuides.clear();
  },

  tick(o) {
    const units = [];
    const alive = o.units.filter(u => u.alive);
    const contacts = o.contacts || [];
    const warnings = o.warnings || [];
    const threats = o.threats || [];
    const enemyTargets = (o.targets || []).filter(t => t.side !== o.side && t.hp > 0);
    const ownTargets = (o.targets || []).filter(t => t.side === o.side && t.hp > 0);

    // Count friendly missiles still airborne
    const myMissiles = o.missiles || [];

    for (const u of alive) {
      const spec = rules.craft[u.kind] || {};
      const p = [u.x * M, u.y * M, u.alt * M];
      const v = mul(u.vel, 1 / FP);
      const speed = len(v);
      const nose = mul(u.nose || u.fwd, 1 / FP);
      const wingMaxG = Math.max(1.2, (u.gAvailable / FP) / Math.max(0.4, (u.weight || FP) / FP));
      // Respect pilot strain so we never blackout
      const strain = (u.strain || 0) / FP;
      const safeG = strain > 0.55 ? 3.5 : Math.min((spec.gMax || 7) * 0.92, wingMaxG * 0.92, 6.4);

      const order = {
        id: u.id,
        throttle: FP,
        boost: false,
      };

      // Check missile/RWR threats
      let closestThreat = null, threatDist = Infinity;
      for (const th of threats) {
        const tp = [th.x * M, th.y * M, th.alt * M];
        const d = len(sub(tp, p));
        if (d < threatDist) { threatDist = d; closestThreat = tp; }
      }
      const myWarn = warnings.find(w => w.unit === u.id && (w.level === "missile" || w.level === "lock"));

      // Flare against close visual threats (likely heat-seekers)
      if (closestThreat && threatDist < 2800 && u.flares > 0 && (o.tick % 6 === 0)) {
        order.flare = true;
      }

      // Pick best air target
      let bestC = null, bestCScore = -1e9;
      for (const c of contacts) {
        const cp = [c.x * M, c.y * M, c.alt * M];
        const d = len(sub(cp, p));
        const toC = norm(sub(cp, p));
        const align = dot(nose, toC);
        let sc = align * 120 - d / 250;
        if (u.lock && u.lock.target === c.id) sc += 200; // keep existing lock!
        if (c.kind === "anvil") sc += 45; // bombers win matches if ignored
        if (sc > bestCScore) { bestCScore = sc; bestC = c; }
      }

      // Weapons: Radar & Heat lock + Gun
      if (bestC) {
        const cp = [bestC.x * M, bestC.y * M, bestC.alt * M];
        const cv = bestC.vel ? mul(bestC.vel, 1 / FP) : [0, 0, 0];
        const toC = sub(cp, p);
        const d = len(toC);
        const cosOff = dot(nose, norm(toC));

        // Prefer continuing active lock if still valid; only command launch when launchReady
        if (u.launchReady !== false) {
          if (u.lock && u.lock.target === bestC.id) {
            order.launch = { weapon: u.lock.weapon, target: bestC.id };
          } else if ((u.radar || 0) > 0 && d > 3500 && d < (spec.radarRange ? spec.radarRange * M * 0.95 : 19000) && cosOff > 0.55) {
            order.launch = { weapon: "radar", target: bestC.id };
          } else if ((u.heat || 0) > 0 && d > 700 && d < 4200 && cosOff > 0.89) {
            order.launch = { weapon: "heat", target: bestC.id };
          }
        }

        // Gun firing with ballistic lead within 1400m
        if (d < 1400 && (u.ammo || 0) > 0) {
          const muzzle = (rules.gun?.muzzle || 900 * FP) / FP;
          const tof = d / Math.max(300, muzzle);
          const leadPos = add(cp, mul(cv, tof));
          const leadDir = norm(sub(leadPos, p));
          if (dot(nose, leadDir) > 0.992) {
            order.fire = true;
          }
        }
      }

      // Flight direction priority:
      // 1. Hard terrain & arena boundary safety
      // 2. Wingman deconfliction (avoid mid-air collision!)
      // 3. Evade close missile
      // 4. Intercept enemy aircraft / maintain radar cone if guiding missile
      // 5. Strike enemy ground targets with bombs (wardens)
      let dir = [v[0], v[1], 0];
      let useMaxG = safeG;
      let emergency = false;

      // Ground lookahead (10s)
      let minClear = Infinity;
      for (let t = 0; t <= 10; t++) {
        const gx = p[0] + v[0] * t;
        const gy = p[1] + v[1] * t;
        const gz = p[2] + Math.min(0, v[2]) * t;
        minClear = Math.min(minClear, gz - ground(gx, gy));
      }

      const margin = 3500;
      const outBounds = p[0] < margin || p[0] > arenaSizeM - margin || p[1] < margin || p[1] > arenaSizeM - margin;

      if (minClear < 1100 || p[2] < 1600) {
        dir = [v[0], v[1], Math.max(speed * 0.85, 160)];
        useMaxG = Math.min(wingMaxG, spec.gMax || 7);
        order.boost = speed < 170;
        emergency = true;
      } else if (outBounds) {
        const toCenter = [arenaSizeM * 0.5 - p[0], arenaSizeM * 0.5 - p[1], clamp(5200 - p[2], -600, 600)];
        dir = toCenter;
        emergency = true;
      }

      // Wingman separation
      if (!emergency) {
        for (const w of alive) {
          if (w.id === u.id) continue;
          const wp = [w.x * M, w.y * M, w.alt * M];
          const sep = sub(p, wp);
          if (len(sep) < 450) {
            dir = add(norm(sep), [0, 0, u.id > w.id ? 0.4 : -0.4]);
            emergency = true;
            break;
          }
        }
      }

      if (!emergency) {
        if (closestThreat && threatDist < 3200) {
          // Break turn perpendicular to incoming missile!
          const toTh = norm(sub(closestThreat, p));
          const perp = [-toTh[1], toTh[0], p[2] > 3500 ? -0.25 : 0.25];
          dir = perp;
          useMaxG = Math.min(wingMaxG * 0.95, spec.gMax || 7);
          order.boost = speed < 260 && (u.fuel || 0) > 0.25 * FP;
        } else if (myWarn && myWarn.level === "missile" && (!u.lock)) {
          // Notch radar missile: fly 90 deg to RWR bearing and dive slightly if high
          const rad = (myWarn.bearing / 4096) * 2 * Math.PI;
          dir = [-Math.sin(rad), Math.cos(rad), p[2] > 3500 ? -0.2 : 0.15];
          useMaxG = Math.min(wingMaxG * 0.9, 6.2);
          order.boost = speed < 250 && (u.fuel || 0) > 0.25 * FP;
        } else if (bestC) {
          const cp = [bestC.x * M, bestC.y * M, bestC.alt * M];
          const cv = bestC.vel ? mul(bestC.vel, 1 / FP) : [0, 0, 0];
          const d = len(sub(cp, p));
          // Lead pursuit into missile/gun envelope, keep energy altitude advantage
          const leadT = clamp(d / 600, 0.5, 6);
          const aimPt = add(cp, mul(cv, leadT * 0.6));
          // Maintain safe floor above mountains
          const safeAlt = Math.max(ground(aimPt[0], aimPt[1]) + 1500, 2600);
          aimPt[2] = Math.max(aimPt[2], safeAlt);
          dir = sub(aimPt, p);
          // Use afterburner when closing or recovering energy in dogfight
          if (speed < 220 && (u.fuel || 0) > 0.3 * FP) order.boost = true;
          else if (d < 8000 && speed < 255 && (u.fuel || 0) > 0.35 * FP) order.boost = true;
        } else if (enemyTargets.length > 0) {
          // Sweep toward enemy ground targets (keeps radar scanning enemy half + lets wardens bomb!)
          const tgt = enemyTargets[u.id % enemyTargets.length];
          const tp = [tgt.x * M, tgt.y * M, tgt.alt * M];
          const horiz = Math.hypot(tp[0] - p[0], tp[1] - p[1]);
          const cruiseAlt = Math.max(tp[2] + 3200, 5200);
          dir = [tp[0] - p[0], tp[1] - p[1], clamp(cruiseAlt - p[2], -horiz * 0.25, horiz * 0.25)];
          // Release bomb when approaching target along flight path (simple ballistic drop estimation)
          if ((u.bombs || 0) > 0 && horiz < 2400 && horiz > 350 && p[2] > tp[2] + 1200) {
            const toT2D = norm([tp[0] - p[0], tp[1] - p[1], 0]);
            const v2D = norm([v[0], v[1], 0]);
            if (dot(toT2D, v2D) > 0.96) {
              const fallH = Math.max(100, p[2] - tp[2]);
              const tFall = Math.sqrt((2 * fallH) / 9.81);
              const projDist = Math.hypot(v[0], v[1]) * tFall * 0.88;
              if (Math.abs(projDist - horiz) < 280) {
                order.drop = true;
              }
            }
          }
        } else {
          // Patrol center
          const cx = arenaSizeM * 0.5, cy = arenaSizeM * 0.5;
          const to = [cx - p[0], cy - p[1], 5500 - p[2]];
          dir = Math.hypot(to[0], to[1]) > 4000 ? to : [-to[1], to[0], clamp(to[2] * 0.3, -400, 400)];
        }
      }

      // Energy management throttle
      if (!order.boost) {
        if (speed < 235) order.throttle = FP;
        else if (speed > 310) order.throttle = Math.round(0.65 * FP);
        else order.throttle = Math.round(0.88 * FP);
      }

      const s = steer(u, dir, useMaxG);
      order.roll = s.roll;
      order.pull = s.pull;
      units.push(order);
    }

    return { tick: o.tick, units };
  },
};
