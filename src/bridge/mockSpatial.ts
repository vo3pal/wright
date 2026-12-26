/** Geometry for the offline Studio mock; production uses Roblox CFrame/PivotTo. */
type V = [number,number,number];
type M = [number,number,number,number,number,number,number,number,number];
export interface MockFrame {position:V; rotation:M}
const identity:M = [1,0,0,0,1,0,0,0,1];
const dot = (a:V,b:V) => a.reduce((sum,n,i) => sum+n*b[i]!,0);
const cross = (a:V,b:V):V => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const unit = (a:V):V => {const length=Math.hypot(...a); if(length<1e-5) throw new Error("Direction cannot be zero."); return a.map(n=>n/length) as V;};
const row = (m:M,n:number):V => m.slice(n*3,n*3+3) as V;
const column = (m:M,n:number):V => [m[n]!,m[n+3]!,m[n+6]!];
const multiply = (a:M,b:M):M => Array.from({length:9},(_,i)=>dot(row(a,Math.floor(i/3)),column(b,i%3))) as M;
const rotate = (m:M,v:V):V => [dot(row(m,0),v),dot(row(m,1),v),dot(row(m,2),v)];
const add = (a:V,b:V):V => a.map((n,i)=>n+b[i]!) as V;
const subtract = (a:V,b:V):V => a.map((n,i)=>n-b[i]!) as V;
function euler([pitch,yaw,roll]:V):M {
  const [x,y,z]=[pitch,yaw,roll].map(n=>n*Math.PI/180);
  const [sx,cx,sy,cy,sz,cz]=[Math.sin(x!),Math.cos(x!),Math.sin(y!),Math.cos(y!),Math.sin(z!),Math.cos(z!)];
  return [cy*cz+sy*sx*sz,-cy*sz+sy*sx*cz,sy*cx,cx*sz,cx*cz,-sx,-sy*cz+cy*sx*sz,sy*sz+cy*sx*cz,cy*cx];
}
const vector = (value:unknown):V => {
  if(!Array.isArray(value)||value.length!==3||value.some(n=>typeof n!=="number"||!Number.isFinite(n))) throw new Error("Expected three finite numbers.");
  return value as V;
};
export function mockFrame(raw:any, position:any):MockFrame {
  if(Array.isArray(raw?.components)&&raw.components.length===12) return {position:raw.components.slice(0,3),rotation:raw.components.slice(3)};
  const p = raw?.position ?? (Array.isArray(position)?position:position && [position.x,position.y,position.z]) ?? [0,0,0];
  return {position:vector(p),rotation:raw?.rotation?euler(vector(raw.rotation)):identity};
}
export function transformMockFrame(frame:MockFrame, params:Record<string,unknown>):MockFrame {
  if(params.rotation&&params.lookAt) throw new Error("Choose rotation OR lookAt.");
  if(!params.position&&!params.rotation&&!params.lookAt) throw new Error("Provide position, rotation or lookAt.");
  if(params.space&&params.space!=="local"&&params.space!=="world") throw new Error("space must be world or local.");
  if(params.up&&!params.lookAt) throw new Error("up requires lookAt.");
  const local=params.space==="local";
  const position=params.position?(local?add(frame.position,rotate(frame.rotation,vector(params.position))):vector(params.position)):frame.position;
  let rotation=params.rotation?(local?multiply(frame.rotation,euler(vector(params.rotation))):euler(vector(params.rotation))):frame.rotation;
  if(params.lookAt) {
    const forward=unit(subtract(vector(params.lookAt),position));
    let up=unit(params.up?vector(params.up):[0,1,0]);
    if(Math.abs(dot(forward,up))>0.9999) { if(params.up) throw new Error("up cannot be parallel to look direction."); up=[1,0,0]; }
    const right=unit(cross(forward,up)), actualUp=cross(right,forward);
    rotation=[right[0],actualUp[0],-forward[0],right[1],actualUp[1],-forward[1],right[2],actualUp[2],-forward[2]];
  }
  return {position,rotation};
}
export function moveMockDescendant(old:MockFrame, next:MockFrame, child:MockFrame):MockFrame {
  const inverse:M=[old.rotation[0],old.rotation[3],old.rotation[6],old.rotation[1],old.rotation[4],old.rotation[7],old.rotation[2],old.rotation[5],old.rotation[8]];
  const delta=multiply(next.rotation,inverse);
  return {position:add(next.position,rotate(delta,subtract(child.position,old.position))),rotation:multiply(delta,child.rotation)};
}
export const serializeMockFrame = (frame:MockFrame) => ({__type:"CFrame",components:[...frame.position,...frame.rotation]});
export function describeMockFrame(frame:MockFrame) {
  const m=frame.rotation, x=Math.asin(Math.max(-1,Math.min(1,-m[5])));
  const regular=Math.abs(Math.cos(x))>1e-5;
  return {position:frame.position,rotation:[x,regular?Math.atan2(m[2],m[8]):Math.atan2(-m[6],m[0]),regular?Math.atan2(m[3],m[4]):0].map(n=>n*180/Math.PI),
    forward:column(m,2).map(n=>-n),up:column(m,1),rotationUnit:"degrees",forwardAxis:"-Z",space:"world"};
}
