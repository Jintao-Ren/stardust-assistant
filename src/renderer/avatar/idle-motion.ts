/**
 * 真人数字人整幅画面的细微活动：呼吸（轻微放大、上移）+ 很慢的镜头漂移（像手持 / 笔记本摄像头）。
 * 待机视频能用的只有约 7 秒，再怎么随机走也看得出在循环；叠上这层由几个周期互不成倍数的正弦合成的运动，
 * 同一帧画面每次出现的位置都不一样，循环就不显眼了。整幅一起动，口型不受影响。
 * 纯函数（给时间算变换），便于在测试页里单独看效果。
 */
export interface Motion {
  /** 放大倍数（相对铺满画布的大小，≥1，留出漂移的余量，边上不会露黑） */
  scale: number;
  /** 平移，单位是画布宽 / 高的比例 */
  dx: number;
  dy: number;
  /** 旋转（弧度），极小 */
  rot: number;
}

const TAU = Math.PI * 2;
/** 秒 → 正弦；几个周期取互不成倍数的数，合起来很久才重复一次 */
const wave = (t: number, period: number, phase = 0) => Math.sin(TAU * t / period + phase);

/** 振幅：都很小，单看任何一项几乎察觉不到，合起来是“活着”的感觉 */
export const MOTION = {
  /** 呼吸：约 4.6 秒一次，放大 0.35%、上移 0.25% */
  breathPeriod: 4.6,
  breathScale: 0.0035,
  breathLift: 0.0025,
  /** 漂移：左右、上下各约 0.5%，十几到二十几秒一个来回 */
  drift: 0.005,
  /** 旋转约 0.15° */
  tilt: 0.0026,
  /** 为了漂移不露边，整体先放大这么多 */
  margin: 0.022,
};

export function idleMotion(t: number, k = 1): Motion {
  // 呼吸用两个相近周期的正弦叠加：节奏有快有慢，不像节拍器
  const breath = 0.7 * wave(t, MOTION.breathPeriod) + 0.3 * wave(t, MOTION.breathPeriod * 1.37, 1.1);
  const inhale = (breath + 1) / 2; // 0..1
  const dx = MOTION.drift * (0.6 * wave(t, 17.3, 0.4) + 0.4 * wave(t, 29.1, 2.2));
  const dy = MOTION.drift * (0.5 * wave(t, 13.7, 1.7) + 0.3 * wave(t, 23.9, 0.9)) - MOTION.breathLift * inhale;
  const rot = MOTION.tilt * (0.6 * wave(t, 19.7, 2.9) + 0.4 * wave(t, 31.3, 0.2));
  return { scale: 1 + MOTION.margin * k + MOTION.breathScale * inhale * k, dx: dx * k, dy: dy * k, rot: rot * k };
}
