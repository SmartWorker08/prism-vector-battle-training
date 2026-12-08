// prism-armor: Season 3 Combined Arms controller for battle.training
// Features: O(1)-tick BFS flow-fields (terrainSpeed > 0, 4-connected around class 8 buildings),
//           zero-FF line-of-fire checks, halt-to-shoot 0-deg dispersion, drone/missile data-link,
//           anti-air target prioritization, and incoming artillery evasion.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H;
let passGrid;        // Uint8Array: 1 if terrainSpeed > 0
let safeGrid;        // Uint8Array: 1 if passable & 4-neighbors passable (margin from walls)
let flowFields = []; // BFS next-dir grid for each objective + spawn
let spawnPos;
let objectivesMeta = [];
let lastSayTick = -100;
let enemyMem = new Map(); // id -> { x, y, kind, tick, hpFrac }

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) {
  let d = (b - a) & (FULL - 1);
  return d > FULL / 2 ? d - FULL : d;
}

function isPassTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx] === 1;
}

// 4-connected BFS distance field from a goal tile (for clean building-corner navigation)
function buildDistField(gx, gy) {
  const N = W * H;
  const distArr = new Int32Array(N);
  distArr.fill(1000000);
  const q = new Int32Array(N);
  let head = 0, tail = 0;

  // Find nearest passable tile to goal
  let sx = clamp(gx, 0, W - 1), sy = clamp(gy, 0, H - 1);
  if (!isPassTile(sx, sy)) {
    outer: for (let r = 1; r <= 10; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (isPassTile(sx + dx, sy + dy)) { sx += dx; sy += dy; break outer; }
        }
      }
    }
  }
  const sIdx = sy * W + sx;
  distArr[sIdx] = 0;
  q[tail++] = sIdx;

  const dx4 = [1, -1, 0, 0];
  const dy4 = [0, 0, 1, -1];

  while (head < tail) {
    const idx = q[head++];
    const d0 = distArr[idx];
    const x = idx % W;
    const y = (idx - x) / W;
    for (let k = 0; k < 4; k++) {
      const nx = x + dx4[k];
      const ny = y + dy4[k];
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const nIdx = ny * W + nx;
      if (passGrid[nIdx] === 0) continue;
      // Slight cost preference for open/road tiles & away from building walls
      const t = map.terrain[nIdx];
      let step = t === 5 ? 8 : (t === 1 ? 16 : 10);
      if (safeGrid[nIdx] === 0) step += 4;
      const nd = d0 + step;
      if (nd < distArr[nIdx]) {
        distArr[nIdx] = nd;
        q[tail++] = nIdx;
      }
    }
  }
  return distArr;
}

// Follow gradient of distance field with 2-tile lookahead
function flowWaypoint(field, x, y) {
  const tx = clamp(Math.floor(x / FP), 0, W - 1);
  const ty = clamp(Math.floor(y / FP), 0, H - 1);
  let bestX = tx, bestY = ty, bestD = field[ty * W + tx];
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = tx + dx, ny = ty + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if (passGrid[ny * W + nx] === 0) continue;
      // Ensure 4-connected intermediate tile is passable to avoid clipping corners
      if (dx !== 0 && dy !== 0) {
        if (!isPassTile(tx + Math.sign(dx), ty) || !isPassTile(tx, ty + Math.sign(dy))) continue;
      }
      const d = field[ny * W + nx];
      if (d < bestD) { bestD = d; bestX = nx; bestY = ny; }
    }
  }
  return [(bestX + 0.5) * FP, (bestY + 0.5) * FP];
}

// Check if direct line of fire from shooter u to target (tx, ty) passes near any living friendly ground hull
function hasFriendlyInLine(u, tx, ty, allUnits) {
  const vx = tx - u.x, vy = ty - u.y;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1) return false;
  for (const f of allUnits) {
    if (!f.alive || f.id === u.id || f.kind === "drone") continue;
    const fx = f.x - u.x, fy = f.y - u.y;
    const t = (fx * vx + fy * vy) / lenSq;
    if (t <= 0.02 || t >= 0.98) continue;
    const px = u.x + vx * t - f.x;
    const py = u.y + vy * t - f.y;
    const rad = (rules.units[f.kind]?.radius ?? (0.7 * FP)) + 0.45 * FP;
    if (px * px + py * py < rad * rad) return true;
  }
  return false;
}

// Quick tile LOS check for direct fire (buildings class 8, ruins class 6, >=4 forest)
function hasDirectLOS(ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / (FP * 0.75)));
  let forests = 0;
  let lastIdx = -1;
  for (let i = 1; i < steps; i++) {
    const x = ax + (dx * i) / steps;
    const y = ay + (dy * i) / steps;
    const tx = clamp(Math.floor(x / FP), 0, W - 1);
    const ty = clamp(Math.floor(y / FP), 0, H - 1);
    const idx = ty * W + tx;
    if (idx === lastIdx) continue;
    lastIdx = idx;
    const t = map.terrain[idx];
    if (t === 6 || t === 8) return false;
    if (t === 1) {
      forests++;
      if (forests >= 4) return false;
    }
  }
  return true;
}

function driveTo(u, spec, gx, gy, field, allUnits) {
  let wx = gx, wy = gy;
  if (field) {
    const wp = flowWaypoint(field, u.x, u.y);
    wx = wp[0]; wy = wp[1];
  }
  let want = angleTo(u.x, u.y, wx, wy);

  // Local obstacle & friendly collision avoidance fan
  const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024, 1365, -1365];
  const probeDist = FP * 1.45;
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    const px = u.x + Math.cos(rad) * probeDist;
    const py = u.y + Math.sin(rad) * probeDist;
    const ptx = Math.floor(px / FP), pty = Math.floor(py / FP);
    if (!isPassTile(ptx, pty)) continue;
    // Also check midpoint so we never corner-clip a building
    const mx = Math.floor((u.x + Math.cos(rad) * FP * 0.75) / FP);
    const my = Math.floor((u.y + Math.sin(rad) * FP * 0.75) / FP);
    if (!isPassTile(mx, my)) continue;
    // Avoid driving into friendly ground unit directly ahead
    let hitAlly = false;
    for (const f of allUnits) {
      if (!f.alive || f.id === u.id || f.kind === "drone") continue;
      if (dist(px, py, f.x, f.y) < FP * 1.45) { hitAlly = true; break; }
    }
    if (!hitAlly) { want = a; break; }
  }

  const d = angDiff(u.heading, want);
  const steer = clamp(Math.round((d / Math.max(1, spec.turnRate)) * FP), -FP, FP);
  let throttle = Math.abs(d) > 700 ? Math.round(FP * 0.15) : (Math.abs(d) > 350 ? Math.round(FP * 0.6) : FP);
  if (u.blocked) {
    // Clean unstuck maneuver: reverse + turn away
    throttle = -Math.round(FP * 0.8);
    return { throttle, steer: (u.id & 1) ? FP : -FP };
  }
  return { throttle, steer };
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    // Combined Arms squad: 1 drone (vision over walls/buildings), 1 missile (lofted 70dmg guided),
    // 1 mbt (armor anchor + objective hold), 1 scout (anti-air + fast flank cap) = 2+4+4+2 = 12
    const pick = ["drone", "missile", "mbt", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget && pick.every(k => d.roster.includes(k))) return pick;
    return ["mbt", "mbt", "scout", "scout"];
  },

  hello(h) {
    rules = h.rules;
    map = h.map;
    side = h.side;
    W = map.width;
    H = map.height;

    passGrid = new Uint8Array(W * H);
    safeGrid = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
      passGrid[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    }
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        if (passGrid[i] && passGrid[i - 1] && passGrid[i + 1] && passGrid[i - W] && passGrid[i + W]) {
          safeGrid[i] = 1;
        }
      }
    }

    const sp = map.spawns[side];
    spawnPos = [(sp[0] + 0.5) * FP, (sp[1] + 0.5) * FP];

    objectivesMeta = (h.objectives || []).map(obj => ({
      x: obj.x,
      y: obj.y,
      weight: obj.weight,
      radius: obj.radius,
      field: buildDistField(Math.floor(obj.x / FP), Math.floor(obj.y / FP)),
    }));
    // Append spawn field at the end for resupply routing
    flowFields = objectivesMeta.map(m => m.field);
    flowFields.push(buildDistField(sp[0], sp[1]));
    enemyMem.clear();
    lastSayTick = -100;
  },

  tick(o) {
    const units = [];
    const aliveUnits = o.units.filter(u => u.alive);
    const contacts = o.contacts || [];
    const objectives = o.objectives || [];
    const incoming = o.incoming || [];
    const smokes = o.smokes || [];

    // Update contact memory
    for (const c of contacts) {
      enemyMem.set(c.id, { x: c.x, y: c.y, kind: c.kind, tick: o.tick, hpFrac: c.hpFrac });
    }
    for (const [id, m] of enemyMem) {
      if (o.tick - m.tick > 180) enemyMem.delete(id);
    }

    const centreOpensAt = rules.centreOpensAt ?? 0;
    const mapCenterX = (W * FP) / 2;
    const mapCenterY = (H * FP) / 2;
    const enemySp = map.spawns[1 - side];
    const enemySpawnPos = [(enemySp[0] + 0.5) * FP, (enemySp[1] + 0.5) * FP];

    // Assign ground objectives: find closest unheld flank & centre
    function pickObjIndex(u, preferCentre) {
      let bestIdx = -1, bestScore = -1e9;
      for (let i = 0; i < objectives.length; i++) {
        const obj = objectives[i];
        const isCentre = dist(obj.x, obj.y, mapCenterX, mapCenterY) < 8 * FP;
        if (isCentre && o.tick < Math.max(0, centreOpensAt - 140)) continue;
        const dTiles = dist(u.x, u.y, obj.x, obj.y) / FP;
        let sc = obj.weight * 25 - dTiles * 0.9;
        if (obj.owner === side && obj.state === "held") sc -= 35;
        else if (obj.state === "contested") sc += 18;
        if (preferCentre && isCentre && o.tick >= centreOpensAt - 140) sc += 25;
        if (sc > bestScore) { bestScore = sc; bestIdx = i; }
      }
      if (bestIdx === -1 && objectives.length > 0) bestIdx = 0;
      return bestIdx;
    }

    // Score targets for each weapon type
    function pickTarget(u, spec) {
      const canHitAir = spec.gun?.antiAir !== false && u.kind !== "mbt";
      let best = null, bestScore = -1e9;
      for (const c of contacts) {
        if (c.kind === "drone" && !canHitAir) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        if (u.kind === "missile") {
          if (d < spec.gun.minRange * 0.9 || d > spec.gun.maxRange * 1.05) continue;
          // Sticky lock bonus so we never drop an active lock!
          let sc = 100 - d / FP;
          if (u.lockTarget === c.id) sc += 250 + u.lockTicks * 3;
          if (c.kind === "missile" || c.kind === "artillery") sc += 60;
          else if (c.kind === "mbt") sc += 50;
          else if (c.kind === "apc") sc += 35;
          else if (c.kind === "drone") sc -= 40; // save guided ammo for armored units
          if (c.hpFrac <= 24576) sc += 20;
          if (sc > bestScore) { bestScore = sc; best = c; }
        } else {
          if (d > spec.gun.maxRange * 1.35) continue;
          let sc = 120 - d / FP * 2;
          if (c.kind === "drone" && canHitAir) sc += 95; // erase enemy spotter fast!
          else if (c.kind === "missile" || c.kind === "artillery") sc += 55;
          else if (c.kind === "mbt") sc += 30;
          if (c.hpFrac <= 24576) sc += 35;
          if (u.kind === "mbt" && !hasDirectLOS(u.x, u.y, c.x, c.y)) sc -= 120;
          if (sc > bestScore) { bestScore = sc; best = c; }
        }
      }
      return best;
    }

    let sayText = null;

    for (const u of aliveUnits) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };

      // Check incoming artillery splash dodge for ground units
      let dodgeVec = null;
      if (u.kind !== "drone" && incoming.length > 0) {
        for (const inc of incoming) {
          const d = dist(u.x, u.y, inc.x, inc.y);
          if (d < 4.5 * FP) {
            const away = angleTo(inc.x, inc.y, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            dodgeVec = [u.x + Math.cos(rad) * 6 * FP, u.y + Math.sin(rad) * 6 * FP];
            break;
          }
        }
      }

      if (u.kind === "drone") {
        // Drone: fly high-value overwatch between centre & enemy half, stay out of smoke and AA range
        let gx = mapCenterX, gy = mapCenterY;
        // Look for any enemy AA threat (scout/apc/missile)
        let nearestAA = null, aaDist = Infinity;
        for (const c of contacts) {
          if (c.kind === "scout" || c.kind === "apc" || c.kind === "missile") {
            const d = dist(u.x, u.y, c.x, c.y);
            if (d < aaDist) { aaDist = d; nearestAA = c; }
          }
        }
        if (nearestAA && aaDist < 21 * FP) {
          // Kite back at standoff distance so we keep spotting (36t sensor) without dying to 18t scout gun
          const away = angleTo(nearestAA.x, nearestAA.y, u.x, u.y);
          const rad = (away / FULL) * 2 * Math.PI;
          gx = clamp(u.x + Math.cos(rad) * 12 * FP, 6 * FP, (W - 6) * FP);
          gy = clamp(u.y + Math.sin(rad) * 12 * FP, 6 * FP, (H - 6) * FP);
        } else if (contacts.length > 0) {
          // Orbit around centroid of visible enemies at ~24 tiles
          let cx = 0, cy = 0;
          for (const c of contacts) { cx += c.x; cy += c.y; }
          cx /= contacts.length; cy /= contacts.length;
          const ang = (angleTo(cx, cy, u.x, u.y) + 220) & (FULL - 1);
          const rad = (ang / FULL) * 2 * Math.PI;
          gx = clamp(cx + Math.cos(rad) * 23 * FP, 6 * FP, (W - 6) * FP);
          gy = clamp(cy + Math.sin(rad) * 23 * FP, 6 * FP, (H - 6) * FP);
        } else {
          // Sweep toward objectives and enemy side to establish early lock
          const phase = Math.floor(o.tick / 140) % Math.max(1, objectives.length + 1);
          if (phase < objectives.length) {
            gx = objectives[phase].x;
            gy = objectives[phase].y;
          } else {
            gx = (mapCenterX + enemySpawnPos[0]) * 0.5;
            gy = (mapCenterY + enemySpawnPos[1]) * 0.5;
          }
        }
        // Avoid sitting inside active smoke clouds (s3 smokeBlocksAir)
        for (const sm of smokes) {
          if (dist(gx, gy, sm.x, sm.y) < sm.radius + 3 * FP) {
            const away = angleTo(sm.x, sm.y, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            gx = clamp(sm.x + Math.cos(rad) * (sm.radius + 6 * FP), 6 * FP, (W - 6) * FP);
            gy = clamp(sm.y + Math.sin(rad) * (sm.radius + 6 * FP), 6 * FP, (H - 6) * FP);
          }
        }
        if (o.canMove) {
          const want = angleTo(u.x, u.y, gx, gy);
          const d = angDiff(u.heading, want);
          order.steer = clamp(Math.round((d / Math.max(1, spec.turnRate)) * FP), -FP, FP);
          order.throttle = Math.abs(d) > 800 ? Math.round(FP * 0.4) : FP;
        }
        units.push(order);
        continue;
      }

      const target = pickTarget(u, spec);

      if (u.kind === "missile") {
        // Missile carrier: stay at 24-35 tile standoff behind allies, hold continuous lock, resupply when empty
        if (target && u.ammo !== 0) {
          order.target = target.id;
          const d = dist(u.x, u.y, target.x, target.y);
          const needLock = spec.gun.lockTicks ?? 50;
          if (u.lockTarget === target.id && u.lockTicks >= needLock - 1 && u.reload === 0 && d >= spec.gun.minRange && d <= spec.gun.maxRange) {
            order.fire = true;
            if (o.tick - lastSayTick >= 80) sayText = `Missile launch -> ${target.kind} (${Math.round(d / FP)}t)`;
          }
        }
        if (o.canMove) {
          if (dodgeVec) {
            const mv = driveTo(u, spec, dodgeVec[0], dodgeVec[1], null, aliveUnits);
            order.throttle = mv.throttle; order.steer = mv.steer;
          } else if (u.ammo === 0) {
            // Resupply at own spawn
            if (dist(u.x, u.y, spawnPos[0], spawnPos[1]) > 2.2 * FP) {
              const mv = driveTo(u, spec, spawnPos[0], spawnPos[1], flowFields[flowFields.length - 1], aliveUnits);
              order.throttle = mv.throttle; order.steer = mv.steer;
            } else {
              order.throttle = 0; order.steer = 0;
            }
          } else {
            // Find nearest enemy ground threat
            let nearestThreat = null, tDist = Infinity;
            for (const c of contacts) {
              if (c.kind === "drone") continue;
              const d = dist(u.x, u.y, c.x, c.y);
              if (d < tDist) { tDist = d; nearestThreat = c; }
            }
            if (nearestThreat && tDist < 22 * FP) {
              // Retreat towards own spawn to stay at safe standoff
              const mv = driveTo(u, spec, spawnPos[0], spawnPos[1], flowFields[flowFields.length - 1], aliveUnits);
              order.throttle = mv.throttle; order.steer = mv.steer;
            } else if (!target || dist(u.x, u.y, target.x, target.y) > 36 * FP) {
              // Advance cautiously toward best unheld objective
              const oi = pickObjIndex(u, false);
              const obj = objectives[oi];
              if (obj && dist(u.x, u.y, obj.x, obj.y) > 14 * FP) {
                const mv = driveTo(u, spec, obj.x, obj.y, flowFields[oi], aliveUnits);
                order.throttle = mv.throttle; order.steer = mv.steer;
              } else if (obj && contacts.length === 0) {
                const mv = driveTo(u, spec, obj.x, obj.y, flowFields[oi], aliveUnits);
                order.throttle = mv.throttle; order.steer = mv.steer;
              }
            }
          }
        }
        units.push(order);
        continue;
      }

      // Direct-fire ground units: MBT & Scout (& APC if ever drafted)
      let wantHaltToShoot = false;
      if (target) {
        const d = dist(u.x, u.y, target.x, target.y);
        // Simple lead prediction for moving target
        const shellSpd = spec.gun.shellSpeed || (2.5 * FP);
        const tof = d / shellSpd;
        const trad = (target.heading / FULL) * 2 * Math.PI;
        const leadX = Math.round(target.x + Math.cos(trad) * target.speed * tof * 0.75);
        const leadY = Math.round(target.y + Math.sin(trad) * target.speed * tof * 0.75);
        order.aimAt = [leadX, leadY];

        const aimAng = angleTo(u.x, u.y, leadX, leadY);
        const aimed = Math.abs(angDiff(u.turret, aimAng)) <= spec.gun.aimTolerance;
        const clearLOS = target.kind === "drone" || hasDirectLOS(u.x, u.y, target.x, target.y);
        const clearFF = target.kind === "drone" || !hasFriendlyInLine(u, target.x, target.y, aliveUnits);

        if (d <= spec.gun.maxRange * 0.98 && clearLOS && clearFF) {
          // Halt briefly right before firing MBT to get 0-deg dispersion in Season 3!
          if (u.kind === "mbt" && u.reload <= 6 && aimed) {
            wantHaltToShoot = true;
          }
          if (u.reload === 0 && aimed && u.ammo !== 0) {
            // Only shoot when speed is low for MBT (unless point-blank)
            if (u.kind !== "mbt" || Math.abs(u.speed) < spec.maxSpeed * 0.25 || d < 12 * FP) {
              order.fire = true;
            }
          }
        }
      }

      if (o.canMove) {
        if (dodgeVec) {
          const mv = driveTo(u, spec, dodgeVec[0], dodgeVec[1], null, aliveUnits);
          order.throttle = mv.throttle; order.steer = mv.steer;
        } else if (u.ammo === 0 && u.kind === "mbt") {
          if (dist(u.x, u.y, spawnPos[0], spawnPos[1]) > 2.2 * FP) {
            const mv = driveTo(u, spec, spawnPos[0], spawnPos[1], flowFields[flowFields.length - 1], aliveUnits);
            order.throttle = mv.throttle; order.steer = mv.steer;
          }
        } else if (wantHaltToShoot) {
          // Angle front armor toward target while halted
          order.throttle = 0;
          order.steer = 0;
        } else {
          // Scout hunts enemy drones & caps flanks; MBT anchors high-value objectives
          let moved = false;
          if (u.kind === "scout" && target && target.kind === "drone") {
            const d = dist(u.x, u.y, target.x, target.y);
            if (d > spec.gun.maxRange * 0.65) {
              const mv = driveTo(u, spec, target.x, target.y, null, aliveUnits);
              order.throttle = mv.throttle; order.steer = mv.steer;
              moved = true;
            }
          }
          if (!moved) {
            const oi = pickObjIndex(u, u.kind === "mbt");
            const obj = objectives[oi];
            if (obj) {
              const dObj = dist(u.x, u.y, obj.x, obj.y);
              if (dObj > obj.radius * 0.55) {
                const mv = driveTo(u, spec, obj.x, obj.y, flowFields[oi], aliveUnits);
                order.throttle = mv.throttle; order.steer = mv.steer;
              } else if (target) {
                // Inside objective: face front armor toward enemy!
                const want = angleTo(u.x, u.y, target.x, target.y);
                const diff = angDiff(u.heading, want);
                order.steer = clamp(Math.round((diff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
                order.throttle = 0;
              }
            }
          }
        }
      }

      units.push(order);
    }

    const res = { units };
    if (sayText && o.tick - lastSayTick >= 80) {
      res.say = sayText;
      lastSayTick = o.tick;
    } else if (o.tick === 40) {
      res.say = `Prism S3 online (${map.family || "nature"})`;
      lastSayTick = o.tick;
    }
    return res;
  },
};
