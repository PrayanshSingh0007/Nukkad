import type { AvatarLook } from '@nukkad/shared';
import { CharacterBody } from '../physics/characterBody.ts';
import type { PhysicsWorld } from '../physics/physicsWorld.ts';
import { Avatar } from '../player/avatar/avatar.ts';
import { SCOOTER, driveAccel, gearAt, gearCount } from './vehicleSpecs.ts';
import type { VehicleSpec } from './vehicleSpecs.ts';

/** Physics runs in fixed steps of 1/60 s, however fast or slow the screen draws. */
export const STEP_S = 1 / 60;
const RUN_SPEED = 5; // metres per second with the stick fully pushed
const ACCELERATION = 14; // how quickly the player reaches the wanted speed
const MAX_STEPS_PER_FRAME = 5;

const MAX_LEAN = 0.38;

/**
 * The player you control: a physics body, the avatar drawn for it, and the walking logic
 * between them. Positions are smoothed between physics steps so movement looks fluid at any fps.
 */
export class LocalPlayer {
  body: CharacterBody;
  readonly avatar: Avatar;
  /** Where the avatar is drawn this frame (feet). */
  x = 0;
  y = 0;
  z = 0;
  /** Speed along the ground, measured from what really happened (walls included). */
  speed = 0;
  /** The vehicle you are driving, or null when walking. */
  vehicle: VehicleSpec | null = null;
  /** Handbrake held (drift). */
  handbrake = false;
  /** Vehicle direction (radians, avatar convention) and speed (negative = backwards). */
  heading = 0;
  rideSpeed = 0;
  lean = 0;
  /** Body motion from weight transfer, radians: nose up on the throttle, down on the brakes; roll in corners. */
  bodyPitch = 0;
  bodyRoll = 0;
  /** Smoothed forward acceleration, m/s² (for the camera and the engine sound). */
  longAccel = 0;
  /** Throttle you are giving (0–1), for the engine sound. */
  throttle = 0;
  /** How hard you brake (0–1): the stick against the way you are rolling. For brake lights and marks. */
  brake = 0;
  /** How much the tyres are sliding sideways (0 = gripping, 1 = full drift). */
  slip = 0;
  private yawVelocity = 0;
  /** How fast the car is turning, rad/s (the camera looks into the turn). */
  get turnRate(): number {
    return this.yawVelocity;
  }
  /**
   * Cruise control: the speed held (m/s), or null. Braking or the handbrake switch it off; the
   * accelerator overrides it, and letting go keeps the new speed if it is higher.
   */
  cruise: number | null = null;
  private cruiseOverride = false;
  /** 0 dry … 1 soaked road (less grip, longer braking). Set by the game. */
  wet = 0;
  /** Called when you hit something hard: how hard, 0–1. */
  onCrash: ((hard: number) => void) | null = null;
  /** Weight transfer on springs: how fast the body is pitching and rolling. */
  private bodyPitchSpeed = 0;
  private bodyRollSpeed = 0;
  /** The body's vertical speed last step (a kerb or a dip changes it sharply). */
  private lastRise = 0;
  /** Seconds before another crash counts (one impact, one hit). */
  private crashWait = 0;
  /** Gearbox: the gear you are in, and the moment of an upshift (drive cut), seconds. */
  private gear = 1;
  private shiftLeft = 0;
  /** The body's actual ground velocity, m/s (for tyre smoke). */
  get velocity(): [number, number] {
    return [this.velocityX, this.velocityZ];
  }
  private readonly physics: PhysicsWorld;
  private readonly limit: number;
  private velocityX = 0;
  private velocityZ = 0;
  private previous = { x: 0, y: 0, z: 0 };
  private accumulator = 0;
  private smoothY: number;

  /** @param limit players cannot walk further than this from the centre (the soft world edge) */
  constructor(physics: PhysicsWorld, look: AvatarLook, x: number, y: number, z: number, limit: number) {
    this.physics = physics;
    this.limit = limit;
    this.body = new CharacterBody(physics, x, y, z);
    this.avatar = new Avatar(look);
    this.previous = { x, y, z };
    this.smoothY = y;
    this.x = x;
    this.y = y;
    this.z = z;
  }

  /**
   * Advances the player by one drawn frame.
   * @param moveX,moveY the stick / keys (-1…1)   @param yaw the camera direction: "forward" on the stick means "away from the camera"
   */
  get riding(): boolean {
    return this.vehicle !== null;
  }

  /** Your own scooter (the Ride button). */
  setRiding(on: boolean): void {
    if (on) this.enterVehicle(SCOOTER, this.body.x, this.body.z, this.avatar.facing);
    else this.exitVehicle();
  }

  /** Gets into a vehicle standing at (x, z) facing `heading`. The collision body becomes the vehicle's size. */
  enterVehicle(vehicle: VehicleSpec, x: number, z: number, heading: number): void {
    const y = this.body.y;
    this.swapBody(new CharacterBody(this.physics, x, y + 0.2, z, vehicle.radius, vehicle.radius > 0.5 ? 0.12 : 0.4));
    this.vehicle = vehicle;
    this.heading = heading;
    this.rideSpeed = 0;
    this.yawVelocity = 0;
    this.bodyPitch = 0;
    this.bumpHeave = 0;
    this.bumpPitch = 0;
    this.bodyPitchSpeed = 0;
    this.bodyRollSpeed = 0;
    this.lastRise = 0;
    this.cruise = null;
    this.heaveSpeed = 0;
    this.pitchSpeed = 0;
    this.bodyRoll = 0;
    this.longAccel = 0;
    this.slip = 0;
    this.velocityX = 0;
    this.velocityZ = 0;
    this.steerInput = 0;
    this.lean = 0;
  }

  /** Gets out on the left side. Returns where the vehicle was left (for parking it there). */
  exitVehicle(): { x: number; y: number; z: number; heading: number } | null {
    const vehicle = this.vehicle;
    if (!vehicle) return null;
    const left = { x: this.body.x, y: this.body.y, z: this.body.z, heading: this.heading };
    const side = vehicle.radius + 0.7;
    const x = left.x - Math.cos(this.heading) * side;
    const z = left.z + Math.sin(this.heading) * side;
    this.swapBody(new CharacterBody(this.physics, x, left.y + 0.3, z));
    this.vehicle = null;
    this.rideSpeed = 0;
    this.velocityX = 0;
    this.velocityZ = 0;
    return left;
  }

  private swapBody(next: CharacterBody): void {
    this.body.dispose();
    this.body = next;
    this.previous = { x: next.x, y: next.y, z: next.z };
    this.accumulator = 0;
  }

  /** EMOTES index you are doing (0 = none). Any movement ends it. */
  emote = 0;
  /** Sitting on a seat: where, and which way you face. */
  seat: { x: number; y: number; z: number; facing: number } | null = null;
  /** Standing on a moving walkway or escalator: carried along at this velocity (m/s, world). */
  readonly conveyor = { x: 0, y: 0, z: 0 };
  /** Speed-breakers: the hump's height above the road at a point (0 = none). Set by the game. */
  bumpAt: ((x: number, z: number) => number) | null = null;
  /** Called the moment a wheel hits a speed-breaker: how hard, 0–1. */
  onBump: ((hard: number) => void) | null = null;
  /** The vehicle's body on its springs over a bump: rise (m) and nose-up pitch (rad). */
  bumpHeave = 0;
  bumpPitch = 0;
  private heaveSpeed = 0;
  private pitchSpeed = 0;
  /** Which axles (front, rear) are on a hump right now. */
  private readonly onHump = [false, false];
  /** Carried (riding a lift): drawn here, standing still, no physics until let go. */
  hold: { x: number; y: number; z: number } | null = null;

  update(dt: number, moveX: number, moveY: number, yaw: number, groundAt: (x: number, z: number) => number): void {
    const moving = Math.hypot(moveX, moveY) > 0.08;
    if (this.hold) {
      this.x = this.hold.x;
      this.y = this.hold.y;
      this.z = this.hold.z;
      this.smoothY = this.y;
      this.speed = 0;
      this.avatar.update(dt, this.x, this.y, this.z, { speed: 0, heading: null, grounded: true, emote: 0 });
      return;
    }
    if (this.seat) {
      if (!moving) {
        // Sitting: no physics, the body stays put.
        this.x = this.seat.x;
        this.y = this.seat.y;
        this.z = this.seat.z;
        this.speed = 0;
        this.avatar.update(dt, this.x, this.y, this.z, { speed: 0, heading: this.seat.facing, grounded: true, emote: 3 });
        return;
      }
      // Standing up: step forward off the seat.
      const f = this.seat.facing;
      this.body.teleport(this.seat.x - Math.sin(f) * 0.7, this.seat.y + 0.9, this.seat.z - Math.cos(f) * 0.7);
      this.resetMotion();
      this.seat = null;
      this.emote = 0;
    }
    if (moving) this.emote = 0;
    if (this.vehicle) {
      this.updateRide(dt, this.vehicle, moveX, moveY, groundAt);
      return;
    }
    const forwardX = -Math.sin(yaw);
    const forwardZ = -Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);
    const wantX = (rightX * moveX + forwardX * moveY) * RUN_SPEED;
    const wantZ = (rightZ * moveX + forwardZ * moveY) * RUN_SPEED;

    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= STEP_S && steps < MAX_STEPS_PER_FRAME) {
      this.step(wantX, wantZ, groundAt);
      this.accumulator -= STEP_S;
      steps++;
    }
    if (steps === MAX_STEPS_PER_FRAME) this.accumulator = 0; // a very slow frame: don't try to catch up

    const blend = this.accumulator / STEP_S;
    const body = this.body;
    this.x = this.previous.x + (body.x - this.previous.x) * blend;
    this.z = this.previous.z + (body.z - this.previous.z) * blend;
    const y = this.previous.y + (body.y - this.previous.y) * blend;
    // Kerbs and steps are climbed in one physics step; easing the height hides the pop.
    this.smoothY += (y - this.smoothY) * Math.min(1, dt * 18);
    if (Math.abs(y - this.smoothY) > 1.5) this.smoothY = y;
    // Walking over a speed-breaker: feet on top of the hump.
    this.y = this.smoothY + (this.bumpAt ? this.bumpAt(this.x, this.z) : 0);

    const heading = moving ? Math.atan2(-wantX, -wantZ) : null;
    this.avatar.update(dt, this.x, this.y, this.z, { speed: this.speed, heading, grounded: body.grounded, emote: this.emote });
  }

  /** Stick up/down = throttle and brake, left/right = steer. */
  private updateRide(dt: number, vehicle: VehicleSpec, moveX: number, moveY: number, groundAt: (x: number, z: number) => number): void {
    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= STEP_S && steps < MAX_STEPS_PER_FRAME) {
      this.rideStep(vehicle, moveX, moveY, groundAt);
      this.accumulator -= STEP_S;
      steps++;
    }
    if (steps === MAX_STEPS_PER_FRAME) this.accumulator = 0;
    this.smoothDrawnPosition(dt);
    this.y += this.bumpHeave;
    const share = Math.min(1, Math.abs(this.rideSpeed) / vehicle.maxSpeed);
    const leanTarget = vehicle.leans ? -this.steerInput * share * MAX_LEAN * Math.sign(this.rideSpeed || 1) : 0;
    this.lean += (leanTarget - this.lean) * Math.min(1, dt * 6);
    this.avatar.object.visible = vehicle.driverVisible;
    this.avatar.update(dt, this.x, this.y, this.z, { speed: Math.abs(this.rideSpeed), heading: this.heading, grounded: this.body.grounded, riding: vehicle.driverVisible, scooter: vehicle === SCOOTER, helmet: vehicle === SCOOTER || vehicle.leans === true, lean: this.lean, grip: vehicle.hands, feet: vehicle.feet, seat: vehicle.seat });
  }

  private steerInput = 0;

  /**
   * One physics step of driving, tuned to feel like an arcade racer rather than a simulator:
   * - power is strongest at low speed and fades towards top speed (air drag), and lifting off
   *   slows you with engine braking and drag, more the faster you go;
   * - steering is quick at low speed and calmer at speed, and the turn is limited by how much
   *   sideways grip the tyres have (≈ 1 g), so a 250 km/h car cannot turn like a scooter;
   * - the car's yaw has some inertia (weight) instead of snapping to the wheel;
   * - with the handbrake the rear lets go: it rotates more and slides, and sliding scrubs speed.
   */
  private rideStep(vehicle: VehicleSpec, moveX: number, moveY: number, groundAt: (x: number, z: number) => number): void {
    let throttle = moveY;
    const before = this.rideSpeed;
    if (this.cruise !== null) {
      if (moveY < -0.05 || this.handbrake || before < 1) {
        this.cruise = null;
        this.cruiseOverride = false;
      } else if (moveY > 0.05) this.cruiseOverride = true;
      else {
        if (this.cruiseOverride) this.cruise = Math.max(this.cruise, before);
        this.cruiseOverride = false;
        // Just enough throttle to hold it (it eases off when going faster, downhill it coasts).
        throttle = Math.max(0, Math.min(1, (this.cruise - before) * 0.7 + 0.12));
        if (before > this.cruise + 0.5) throttle = 0;
      }
    }
    const speed = Math.abs(before);
    const quickness = 8 - 4 * Math.min(1, speed / 40);
    this.steerInput += (moveX - this.steerInput) * Math.min(1, STEP_S * quickness);

    let v = before;
    const share = Math.max(0, v) / vehicle.maxSpeed;
    // Gears: at each upshift the drive is cut for a moment (quicker on fast cars), like a real
    // gearbox; the engine note drops at the same time (game.ts engineRpm).
    const gear = gearAt(vehicle, Math.max(0, v));
    if (gear > this.gear && throttle > 0.05 && gearCount(vehicle) > 1) this.shiftLeft = vehicle.maxSpeed > 60 ? 0.09 : 0.18;
    this.gear = gear;
    this.shiftLeft = Math.max(0, this.shiftLeft - STEP_S);
    // A wet road: the tyres hold less, so braking takes longer.
    const wetGrip = 1 - 0.28 * this.wet;
    if (throttle > 0.05) {
      if (v < -0.3) v += vehicle.brake * wetGrip * throttle * STEP_S;
      else v += driveAccel(vehicle, v) * (this.shiftLeft > 0 ? 0.2 : 1) * throttle * STEP_S;
    } else if (throttle < -0.05) {
      if (v > 0.3) v -= vehicle.brake * wetGrip * (1 + 0.25 * share) * -throttle * STEP_S;
      else v -= Math.min(vehicle.accel, 3) * 0.6 * -throttle * STEP_S;
    } else {
      // Rolling: tyres, engine braking and air drag (which grows with speed²).
      const coast = 0.5 + 1.1 * share + (vehicle.drag ?? 0.0004) * v * v + (this.handbrake ? 4.5 : 0);
      v -= Math.sign(v) * Math.min(Math.abs(v), coast * STEP_S);
    }
    if (this.handbrake && throttle <= 0.05) v -= Math.sign(v) * Math.min(Math.abs(v), 2 * STEP_S);
    this.rideSpeed = Math.min(vehicle.maxSpeed, Math.max(-vehicle.reverse, v));
    this.throttle = Math.max(0, throttle);
    this.brake = (throttle < -0.05 && before > 0.3) || (throttle > 0.05 && before < -0.3) ? Math.abs(throttle) : 0;

    // The turn: bicycle model, less lock at speed, capped by tyre grip, with yaw inertia.
    const absShare = Math.min(1, Math.abs(this.rideSpeed) / vehicle.maxSpeed);
    const angle = this.steerInput * vehicle.maxSteer * (1 - 0.35 * absShare);
    let targetYaw = (this.rideSpeed / vehicle.wheelbase) * Math.tan(angle);
    const lateralGrip = (vehicle.leans ? 11 : 12.5) * (this.handbrake ? 1.6 : 1) * wetGrip; // m/s²: about 1.2 g, arcade-friendly
    const abs = Math.abs(this.rideSpeed);
    if (abs > 1) targetYaw = Math.max(-lateralGrip / abs, Math.min(lateralGrip / abs, targetYaw));
    const weight = vehicle.leans ? 12 : this.handbrake ? 4 : 7;
    this.yawVelocity += (targetYaw * (this.handbrake ? 1.35 : 1) - this.yawVelocity) * Math.min(1, STEP_S * weight);
    this.heading -= this.yawVelocity * STEP_S;

    const wantX = -Math.sin(this.heading) * this.rideSpeed;
    const wantZ = -Math.cos(this.heading) * this.rideSpeed;
    this.step(wantX, wantZ, groundAt, (this.handbrake ? vehicle.driftGrip : vehicle.grip) * (1 - 0.3 * this.wet));
    this.overBumps(vehicle);
    this.crashWait = Math.max(0, this.crashWait - STEP_S);
    // Kerbs, potholes, a dip at the bottom of a slope: a sudden change in how fast the body rises
    // jolts the springs (the wheels go up first, the body follows and bounces).
    const rise = (this.body.y - this.previous.y) / STEP_S;
    const change = rise - this.lastRise;
    this.lastRise = rise;
    if (this.body.grounded && Math.abs(change) > 1.2 && Math.abs(this.rideSpeed) > 2) {
      const kick = Math.max(-0.5, Math.min(0.5, change * 0.045));
      this.heaveSpeed -= kick;
      this.pitchSpeed += kick * 0.8 * Math.sign(this.rideSpeed);
      if (Math.abs(change) > 3) this.onBump?.(Math.min(1, (Math.abs(change) - 3) / 6));
    }

    // Sliding: the angle between where the car points and where it goes. It scrubs speed.
    const going = Math.hypot(this.velocityX, this.velocityZ);
    if (going > 2) {
      const along = (this.velocityX * wantX + this.velocityZ * wantZ) / (going * (Math.abs(this.rideSpeed) || 1));
      this.slip += (Math.min(1, Math.max(0, 1 - along) * 4) - this.slip) * Math.min(1, STEP_S * 8);
      this.rideSpeed *= 1 - this.slip * 0.35 * STEP_S;
    } else this.slip *= 0.9;

    // Weight transfer, for the body and the camera.
    this.longAccel += ((this.rideSpeed - before) / STEP_S - this.longAccel) * Math.min(1, STEP_S * 6);
    if (!vehicle.leans) {
      // On springs: the nose dives under braking and squats under power, the body rolls out of
      // a turn — and when the load comes off (you stop, or straighten up) it rocks back past
      // level once and settles, like a real car.
      const pitchTarget = Math.max(-0.068, Math.min(0.05, this.longAccel * 0.0065));
      const rollTarget = Math.max(-0.075, Math.min(0.075, this.yawVelocity * this.rideSpeed * 0.0065));
      const k = 85;
      const c = 8.5;
      this.bodyPitchSpeed += (k * (pitchTarget - this.bodyPitch) - c * this.bodyPitchSpeed) * STEP_S;
      this.bodyPitch += this.bodyPitchSpeed * STEP_S;
      this.bodyRollSpeed += (k * (rollTarget - this.bodyRoll) - c * this.bodyRollSpeed) * STEP_S;
      this.bodyRoll += this.bodyRollSpeed * STEP_S;
    }

    // Hitting things: keep only the part of the speed that still goes forward. Grazing a wall
    // or a kerb slides along it with little loss; a head-on hit stops you.
    const tried = Math.hypot(this.velocityX, this.velocityZ) * STEP_S;
    const mx = this.body.x - this.previous.x;
    const mz = this.body.z - this.previous.z;
    const moved = Math.hypot(mx, mz);
    if (tried > 0.05 && moved < tried * 0.85) {
      const forward = (mx * -Math.sin(this.heading) + mz * -Math.cos(this.heading)) / STEP_S;
      const kept = Math.sign(this.rideSpeed) * Math.max(0, Math.abs(forward)) * 0.97;
      const lost = Math.abs(this.rideSpeed) - Math.abs(kept);
      this.rideSpeed = Math.abs(kept) < Math.abs(this.rideSpeed) ? kept : this.rideSpeed;
      // A real hit: the body lurches (nose down into it, a bounce) and the game hears it.
      if (lost > 2.5 && this.crashWait <= 0) {
        this.crashWait = 0.5;
        const hard = Math.min(1, (lost - 2.5) / 12);
        this.bodyPitchSpeed -= hard * 0.9 * Math.sign(this.rideSpeed || 1);
        this.heaveSpeed += hard * 0.5;
        this.onCrash?.(hard);
      }
      this.velocityX = mx / STEP_S;
      this.velocityZ = mz / STEP_S;
    }

    // Stability assist: when sliding without the handbrake and without steering into it,
    // the car gently lines up with where it is going, so slides are easy to catch.
    if (!this.handbrake && this.slip > 0.15 && going > 3) {
      const travel = Math.atan2(-this.velocityX, -this.velocityZ) + (this.rideSpeed < 0 ? Math.PI : 0);
      const diff = Math.atan2(Math.sin(travel - this.heading), Math.cos(travel - this.heading));
      const assist = (1 - Math.min(1, Math.abs(this.steerInput) * 1.5)) * 2.2;
      this.heading += diff * Math.min(1, STEP_S * assist);
    }
  }

  /**
   * Speed-breakers: the hump under the front and rear wheels pushes the body up on its springs
   * (a damped spring, so crawling over rocks it gently and hitting one fast jolts it and makes it
   * bounce), the nose goes up then down, and each hit costs speed, more the faster you go.
   */
  private overBumps(vehicle: VehicleSpec): void {
    const bumpAt = this.bumpAt;
    if (!bumpAt) return;
    const body = this.body;
    const fx = -Math.sin(this.heading);
    const fz = -Math.cos(this.heading);
    const half = vehicle.wheelbase / 2;
    const front = bumpAt(body.x + fx * half, body.z + fz * half);
    const rear = bumpAt(body.x - fx * half, body.z - fz * half);
    [front, rear].forEach((h, i) => {
      const up = h > 0.012;
      if (up && !this.onHump[i]) {
        const v = Math.abs(this.rideSpeed);
        const hard = Math.min(1, Math.max(0, (v - 1.5) / 11));
        this.rideSpeed -= Math.sign(this.rideSpeed) * Math.min(v * 0.3, 0.028 * v * v);
        // The tyre slams into the hump: the body is kicked up (and the nose, by the front wheel).
        this.heaveSpeed += hard * (vehicle.leans ? 1.1 : 0.8);
        this.pitchSpeed += hard * (i === 0 ? 1 : -0.6) * (vehicle.leans ? 0.9 : 0.6);
        this.onBump?.(hard);
      }
      this.onHump[i] = up;
    });
    const k = vehicle.leans ? 170 : 130;
    const c = vehicle.leans ? 10 : 7.5;
    this.heaveSpeed += (k * ((front + rear) / 2 - this.bumpHeave) - c * this.heaveSpeed) * STEP_S;
    this.bumpHeave += this.heaveSpeed * STEP_S;
    const pitch = Math.atan2(front - rear, vehicle.wheelbase);
    this.pitchSpeed += (k * (pitch - this.bumpPitch) - c * this.pitchSpeed) * STEP_S;
    this.bumpPitch += this.pitchSpeed * STEP_S;
  }

  private smoothDrawnPosition(dt: number): void {
    const blend = this.accumulator / STEP_S;
    const body = this.body;
    this.x = this.previous.x + (body.x - this.previous.x) * blend;
    this.z = this.previous.z + (body.z - this.previous.z) * blend;
    const y = this.previous.y + (body.y - this.previous.y) * blend;
    this.smoothY += (y - this.smoothY) * Math.min(1, dt * 18);
    if (Math.abs(y - this.smoothY) > 1.5) this.smoothY = y;
    this.y = this.smoothY;
  }

  private step(wantX: number, wantZ: number, groundAt: (x: number, z: number) => number, grip = ACCELERATION): void {
    const body = this.body;
    this.previous = { x: body.x, y: body.y, z: body.z };
    const ease = Math.min(1, grip * STEP_S);
    this.velocityX += (wantX - this.velocityX) * ease;
    this.velocityZ += (wantZ - this.velocityZ) * ease;
    // On an escalator: carried with it (on top of your own walking).
    const c = this.conveyor;
    if (c.x !== 0 || c.y !== 0 || c.z !== 0) body.carry(c.x * STEP_S, c.y * STEP_S, c.z * STEP_S);

    // The soft edge of the world: you simply cannot walk past it.
    const targetX = Math.min(this.limit, Math.max(-this.limit, body.x + this.velocityX * STEP_S));
    const targetZ = Math.min(this.limit, Math.max(-this.limit, body.z + this.velocityZ * STEP_S));
    body.move(targetX - body.x, targetZ - body.z, STEP_S);
    this.physics.step();

    const moved = Math.hypot(body.x - this.previous.x, body.z - this.previous.z);
    this.speed += (moved / STEP_S - this.speed) * 0.25;

    // Safety net: anyone who ends up under the ground is put back on it.
    const ground = groundAt(body.x, body.z);
    if (body.y < ground - 3) {
      body.teleport(body.x, ground + 0.5, body.z);
      this.previous = { x: body.x, y: body.y, z: body.z };
    }
  }

  /** Forget speed and the last position (after being moved through a door). */
  resetMotion(): void {
    const body = this.body;
    this.velocityX = 0;
    this.velocityZ = 0;
    this.speed = 0;
    this.previous = { x: body.x, y: body.y, z: body.z };
    this.smoothY = body.y;
  }

  dispose(): void {
    this.body.dispose();
    this.avatar.dispose();
  }
}
