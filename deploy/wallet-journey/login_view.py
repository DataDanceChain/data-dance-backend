"""Render a private aggregate report locally. No live API or remote assets."""
import json
import sys

data = json.load(sys.stdin)
print("""<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline'">
<title>DDC 登录分析</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;padding:3vw;font:14px/1.6 system-ui;color:#172b36;background:#f6f8fa}
h1{font-size:25px;margin:0}p{color:#50616c}form{display:flex;flex-wrap:wrap;gap:12px;margin:24px 0}
label{display:grid;gap:4px}select,button{background:white;border:1px solid #bbcbd2;border-radius:8px;font:inherit;padding:7px}
button{align-self:end;cursor:pointer}section{overflow:auto;max-height:65vh;border-radius:10px}
table{width:100%;background:white;border-spacing:0;font-variant-numeric:tabular-nums;white-space:nowrap}
th,td{padding:10px;text-align:right;border-bottom:1px solid #edf0f3}
th{position:sticky;top:0;background:#153444;color:white}td:first-child{text-align:left}
summary{cursor:pointer;color:#006961}tr:hover{background:#effbf7}small{font-size:13px}
</style>
<h1>DDC 登录分析</h1><p id="range"></p>
<form></form><b id="totals"></b>
<p>时间按北京时间显示。耗时仅统计到首页且可剔除交互的已知等待。每组满 20 次计时才显示 P90。明细列出中断位置、原因和成功流程各段中位数（含外跳）。后台时间与其他步骤重叠，不能相加。</p>
<section><table><thead><tr></tr></thead><tbody></tbody></table></section>
<p>明确中断由客户端上报。无终点指 20 分钟后仍无结果。切后台不能证明用户取消。构建标记由客户端上报，缺失时无法推断版本。</p>
<script>const data=""" + json.dumps(data, ensure_ascii=True, allow_nan=False).replace('<', r'\u003c') + """;
const by=s=>document.querySelector(s), rows=data.rows;
const labels={success:'首页',redirectSuccess:'外跳成功',failed:'失败',cancelled:'取消',timedOut:'超时',
 incomplete:'明确中断',noTerminal:'无终点',pending:'观察中',invalid:'冲突'};
function add(parent,tag,value=''){
 const el=document.createElement(tag);el.textContent=value;parent.append(el);return el
}
const local=t=>new Date(Date.parse(t)+28800000).toISOString().slice(0,16).replace('T',' ');
by('#range').textContent=local(data.start)+' 至 '+local(data.end)+' ｜ 观察至 '+local(data.asOf)+
 (data.partial?' ｜ 记录覆盖不完整，首条日志 '+local(data.firstLog):'')+' ｜ 无效事件 '+data.invalidEvents;
const filters={};
for(const [field,label] of Object.entries({start:'时段起点',platform:'平台',channel:'渠道',release:'构建'})){
 const select=add(add(by('form'),'label',label),'select');filters[field]=select;
 add(select,'option','全部').value='';
 for(const val of [...new Set(rows.map(r=>r[field]))].sort()){
  const opt=add(select,'option',field==='start'?local(val):val.length===40?val.slice(0,12):val);
  opt.value=val; opt.title=val;
 }
 select.onchange=draw;
}
const reset=add(by('form'),'button','重置');reset.type='button';
reset.onclick=()=>{by('form').reset();draw()};
for(const title of ['时段起点','平台','渠道','构建','尝试','计时','中位秒','P90 秒',...Object.values(labels),'明细'])
 add(by('tr'),'th',title);
const seconds=v=>v==null?'—':(v/1000).toFixed(3);
const segments={authFrame:'认证页加载',authReply:'发出至回调',sessionFetch:'读取会话',hidden:'回跳页在后台',nativeSetup:'原生 SDK 准备',account:'账号请求',profile:'资料就绪'};
function draw(){
 const result=rows.filter(r=>Object.entries(filters).every(([k,v])=>!v.value||r[k]===v.value));
 const sum=key=>result.reduce((n,r)=>n+(r[key]??r.counts[key]??0),0);
 by('#totals').textContent=['尝试 '+sum('attempts'),'计时 '+sum('samples'),
 ...Object.entries(labels).map(([k,label])=>label+' '+sum(k))].join(' · ');
 by('tbody').replaceChildren();
 for(const r of result){
  const tr=add(by('tbody'),'tr');
  for(const v of [local(r.start),r.platform,r.channel,r.release.slice(0,12),r.attempts,r.samples,
   seconds(r.p50Ms),seconds(r.p90Ms),...Object.keys(labels).map(k=>r.counts[k]||0)])add(tr,'td',v);
  tr.cells[3].title=r.release;
  const td=add(tr,'td');
  if(!r.details.length && !Object.keys(r.phaseMedians||{}).length)continue;
  const details=add(td,'details');add(details,'summary','查看');
  for(const [name,[count,ms]] of Object.entries(r.phaseMedians||{}))
   add(details,'div',segments[name]+' · '+seconds(ms)+' 秒 · '+count+' 次');
  for(const [state,reason,stage,bg,n] of r.details)
   add(details,'div',[labels[state],reason,stage,bg==='backgroundSeen'?'曾切后台':'未记录切后台',n+' 次'].join(' · '));
 }
}
draw();
</script></html>""")
