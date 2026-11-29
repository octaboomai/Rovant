import { injectable, inject } from '@theia/core/shared/inversify';
import { BaseWidget, Message } from '@theia/core/lib/browser/widgets/widget';
import { StatefulWidget } from '@theia/core/lib/browser/shell/shell-layout-restorer';
import { MessageService } from '@theia/core/lib/common/message-service';

/**
 * FEATURE 7: ROS topic viewer + telemetry panel
 * Connects via rosbridge WebSocket and shows live topic data
 */
@injectable()
export class RosTopicsWidget extends BaseWidget implements StatefulWidget {
    static readonly ID    = 'Rovant:ros-topics';
    static readonly LABEL = 'ROS Topics';

    @inject(MessageService) protected readonly messageService: MessageService;

    protected iframe: HTMLIFrameElement | undefined;
    /** rosbridge listens on 9090 (inside WSL on Windows). There is no proxy on
     *  the Theia origin, so window.location.host was never right. Still editable. */
    protected rosbridgeUrl = 'ws://localhost:9090';

    constructor() {
        super();
        this.id             = RosTopicsWidget.ID;
        this.title.label    = RosTopicsWidget.LABEL;
        this.title.caption  = 'Live ROS topic viewer via rosbridge';
        this.title.iconClass = 'codicon codicon-pulse';
        this.title.closable  = true;
        this.node.style.cssText = 'width:100%;height:100%;overflow:hidden;';
    }

    storeState(): object { return { rosbridgeUrl: this.rosbridgeUrl }; }
    restoreState(state: object): void {
        const s = state as { rosbridgeUrl?: string };
        this.rosbridgeUrl = s.rosbridgeUrl || 'ws://localhost:9090';
    }

    protected onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.renderPanel();
    }

    protected onUpdateRequest(msg: Message): void {
        super.onUpdateRequest(msg);
        if (this.iframe) {
            this.iframe.style.width  = `${this.node.clientWidth}px`;
            this.iframe.style.height = `${this.node.clientHeight}px`;
        }
    }

    private renderPanel(): void {
        this.node.innerHTML = '';
        this.iframe = document.createElement('iframe');
        this.iframe.style.cssText = 'width:100%;height:100%;border:none;';
        this.iframe.srcdoc = this.buildPanelHtml();
        this.node.appendChild(this.iframe);
    }

    private buildPanelHtml(): string {
        return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8"/>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#07090d;color:#d4e4f0;font-family:system-ui,sans-serif;font-size:13px;height:100vh;display:flex;flex-direction:column}
.toolbar{padding:10px 14px;background:#0d1620;border-bottom:1px solid rgba(255,255,255,.06);display:flex;gap:8px;align-items:center;flex-shrink:0}
input{flex:1;background:#07090d;border:1px solid rgba(15,223,255,.2);color:#d4e4f0;padding:5px 10px;border-radius:5px;font-size:12px;font-family:monospace}
input:focus{outline:none;border-color:rgba(15,223,255,.5)}
.btn{background:rgba(15,223,255,.1);border:1px solid rgba(15,223,255,.28);color:#0fdfff;padding:5px 12px;border-radius:5px;font-size:12px;cursor:pointer}
.btn:hover{background:rgba(15,223,255,.2)}
.btn.d{background:rgba(255,123,68,.1);border-color:rgba(255,123,68,.3);color:#ff7b44}
.sb{padding:4px 14px;background:#0a1520;font-size:11px;font-family:monospace;display:flex;gap:12px;align-items:center;flex-shrink:0}
.dot{width:8px;height:8px;border-radius:50%;background:#7a94a4;flex-shrink:0}
.dot.ok{background:#10c980}.dot.err{background:#ff7b44}
.body{flex:1;display:grid;grid-template-columns:220px 1fr;overflow:hidden}
.list{background:#0a0f14;border-right:1px solid rgba(255,255,255,.05);overflow-y:auto;display:flex;flex-direction:column}
.lh{padding:8px 12px;font-size:11px;color:#7a94a4;font-family:monospace;border-bottom:1px solid rgba(255,255,255,.05);flex-shrink:0}
.ti{padding:8px 12px;cursor:pointer;border-bottom:1px solid rgba(255,255,255,.03)}
.ti:hover{background:rgba(15,223,255,.05)}
.ti.active{background:rgba(15,223,255,.08);border-left:2px solid #0fdfff}
.tn{font-family:monospace;font-size:11px;color:#d4e4f0;word-break:break-all}
.tt{font-size:10px;color:#7a94a4;margin-top:2px}
.hz{font-size:10px;color:#10c980;float:right}
.dp{overflow-y:auto}
.dh{padding:10px 14px;border-bottom:1px solid rgba(255,255,255,.06);display:flex;gap:8px;align-items:center;background:#0d1620;position:sticky;top:0}
.db{padding:12px 14px;font-family:monospace;font-size:12px;line-height:1.6}
pre{white-space:pre-wrap;word-break:break-all}
.k{color:#0fdfff}.v{color:#10c980}.s{color:#f59e0b}.b{color:#b794f4}
.es{display:flex;flex-direction:column;align-items:center;justify-content:flex-start;height:100%;color:#7a94a4;gap:10px;padding:26px 18px;overflow-y:auto}.gd{max-width:560px;width:100%;display:flex;flex-direction:column;gap:10px}.st{border:1px solid rgba(255,255,255,.08);border-radius:6px;background:#0d1620;padding:9px 11px}.sh{color:#c8d6e0;font-size:11.5px;font-weight:600;margin-bottom:5px}.sc{display:block;font-family:monospace;font-size:11px;color:#10c980;background:#060a0f;border-radius:4px;padding:6px 8px;white-space:pre-wrap;word-break:break-all;user-select:all}.sn{color:#7a94a4;font-size:10.5px;margin-top:5px;line-height:1.5}.warn{border-color:rgba(245,158,11,.35);background:rgba(245,158,11,.06)}.cp{cursor:pointer;color:#0fdfff;font-size:10px;background:none;border:1px solid rgba(15,223,255,.3);border-radius:3px;padding:1px 6px;margin-left:6px}
</style>
</head>
<body>
<div class="toolbar">
  <span style="font-weight:700;color:#0fdfff;font-size:13px">rosbridge</span>
  <input id="url" value="${this.rosbridgeUrl}" placeholder="ws://localhost:9090" spellcheck="false" autocomplete="off"/>
  <button class="btn" id="bc">Connect</button>
  <button class="btn d" id="bd" style="display:none">Disconnect</button>
  <button class="btn" id="bs" title="Render sample drone telemetry with no ROS installed">Simulate</button>
</div>
<div class="sb"><div class="dot" id="dot"></div><span id="st">Not connected</span><span style="color:#7a94a4;margin-left:auto" id="tc"></span></div>
<div class="body">
  <div class="list"><div class="lh" id="lh">Topics (0)</div><div id="li"></div></div>
  <div class="dp" id="dp"><div class="es" id="es"></div></div>
</div>
<script>
var ros=null,topics={},active=null,sub=null,cnt={},lt={};
var dot=document.getElementById('dot'),st=document.getElementById('st'),tc=document.getElementById('tc'),lh=document.getElementById('lh'),li=document.getElementById('li'),dp=document.getElementById('dp');

function setS(cls,txt){dot.className='dot '+(cls||'');st.textContent=txt;}

// Funnel milestone. The panel lives in an iframe, so the event is raised on
// the parent window where the telemetry contribution listens.
function funnel(ev){
  try{ window.parent.dispatchEvent(new CustomEvent('rovant:telemetry',{detail:{event:ev}})); }catch(e){}
}

// Every command a user might need, in the environment that actually runs ROS.
var WSL='wsl.exe bash -lc "source /opt/ros/humble/setup.bash 2>/dev/null; ';
var SRC='source /opt/ros/humble/setup.bash && ';
function step(n,title,cmd,note,warn){
  return '<div class="st'+(warn?' warn':'')+'"><div class="sh">'+n+' — '+title+
    (cmd?'<button class="cp" data-cmd="'+cmd.replace(/"/g,'&quot;')+'">copy</button>':'')+
    '</div>'+(cmd?'<code class="sc">'+cmd.replace(/</g,'&lt;')+'</code>':'')+
    (note?'<div class="sn">'+note+'</div>':'')+'</div>';
}
function showGuide(kind){
  var es=document.getElementById('es'); if(!es) return;
  var h='<div style="font-size:28px;opacity:.3">📡</div>';
  if(kind==='qos'){
    h+='<div style="color:#f59e0b;font-weight:600">Subscribed, but no messages arriving</div><div class="gd">'+
       step('1','Check the publisher is alive','ros2 topic hz /your_topic','If this prints nothing, nothing is publishing — the panel is fine.')+
       step('2','Compare QoS (the usual cause)','ros2 topic info /your_topic --verbose','A RELIABLE subscriber gets zero samples from a BEST_EFFORT publisher, with no error. Sensor drivers commonly publish BEST_EFFORT.')+
       '</div>';
  } else if(kind==='no-topics'){
    h+='<div style="color:#f59e0b;font-weight:600">Connected to rosbridge, but no topics</div><div class="gd">'+
       step('1','Reset the ROS 2 daemon first','ros2 daemon stop && ros2 daemon start','A stale daemon returns an empty topic list even when everything works. This is the one cause here that is not networking.')+
       step('2','Confirm topics exist at all',SRC+'ros2 topic list','If this is also empty, ROS has no nodes running — the bridge is not the problem.')+
       step('3','Check rosbridge is the source',SRC+'ros2 node list | grep rosbridge','If rosbridge is missing, the panel is reading a different ROS graph.')+
       step('4','Discovery or delivery?',SRC+'ros2 topic info /your_topic --verbose','Remote publisher missing means discovery failed. Publisher present but no samples means delivery failed — almost always a QoS mismatch.')+
       '</div>';
  } else if(kind==='failed'){
    h+='<div style="color:#ff6b6b;font-weight:600">rosbridge is not answering</div><div class="gd">'+
       step('1','Is ROS running at all?',WSL+'ros2 topic list"','If this fails, ROS or WSL is the problem — fix that before the bridge.')+
       step('2','Start rosbridge',WSL+'ros2 run rosbridge_server rosbridge_websocket"','Leave that terminal open. It listens on port 9090.')+
       step('3','Direction matters','', 'Windows to WSL over localhost usually works because localhostForwarding is on by default. WSL to Windows is the direction that needs the host IP instead of localhost. They fail differently — test each one.',true)+
       step('4','Check ROS_DOMAIN_ID matches',SRC+'echo $ROS_DOMAIN_ID','Both sides must use the same domain. Empty means 0 on both; a mismatch means two ROS graphs that cannot see each other.',false)+
       step('5','Hyper-V firewall (Windows)','Get-NetFirewallHyperVVMSetting -Name \'{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}\'','A blocked multicast port looks exactly like a broken bridge. Add a rule for the traffic you need — do not disable the firewall.',true)+
       '</div>';
  } else {
    h+='<div style="color:#c8d6e0;font-weight:600">No live topics yet</div>'+
       '<div class="gd"><div class="sn" style="font-size:11.5px;color:#7a94a4">rosbridge is the WebSocket bridge between ROS 2 and this panel. It has to run inside the same environment as ROS — in WSL on Windows.</div>'+
       step('1','No ROS installed? Press Simulate','', 'It renders sample drone telemetry in this panel with no ROS, no WSL and no rosbridge — enough to see what the panel does.')+
       step('2','Otherwise start ROS and rosbridge',WSL+'ros2 run rosbridge_server rosbridge_websocket"','Leave it running in a terminal.')+
       step('3','Then press Connect','', 'Default ws://localhost:9090.')+
       step('4','Nothing appears?','','Use the guidance that appears here — it distinguishes an unreachable bridge from an empty ROS graph, and a discovery failure from a delivery failure.')+
       '</div>';
  }
  es.innerHTML=h;
  Array.prototype.forEach.call(es.querySelectorAll('.cp'),function(b){
    b.onclick=function(){
      try{ navigator.clipboard.writeText(b.getAttribute('data-cmd')); b.textContent='copied'; setTimeout(function(){b.textContent='copy';},1200); }catch(e){}
    };
  });
}
showGuide('idle');

function renderList(){
  var names=Object.keys(topics).sort();
  lh.textContent='Topics ('+names.length+')';tc.textContent=names.length+' topics';li.innerHTML='';
  names.forEach(function(n){
    var d=document.createElement('div');d.className='ti'+(n===active?' active':'');
    var hz=cnt[n]?(cnt[n]/Math.max(1,(Date.now()-lt[n])/1000)).toFixed(1)+' Hz':'';
    d.innerHTML='<div class="tn">'+n+'<span class="hz">'+hz+'</span></div><div class="tt">'+(topics[n]||'unknown')+'</div>';
    d.onclick=function(){subscribe(n);};li.appendChild(d);
  });
}

function colorize(o,i){
  i=i||0;var p='  '.repeat(i);
  if(typeof o==='object'&&o!==null){
    if(Array.isArray(o)){if(!o.length)return'<span class="v">[]</span>';var it=o.slice(0,20).map(function(v){return p+'  '+colorize(v,i+1);});if(o.length>20)it.push(p+'  <span style="color:#7a94a4">...('+o.length+')</span>');return'[\n'+it.join(',\n')+'\n'+p+']';}
    var pairs=Object.entries(o).slice(0,50).map(function(e){return p+'  <span class="k">'+e[0]+'</span>: '+colorize(e[1],i+1);});
    return'{\n'+pairs.join(',\n')+'\n'+p+'}';
  }
  if(typeof o==='string')return'<span class="s">"'+o.replace(/</g,'&lt;').substring(0,200)+'"</span>';
  if(typeof o==='boolean')return'<span class="b">'+o+'</span>';
  return'<span class="v">'+o+'</span>';
}

function renderMsg(n,t,msg){
  cnt[n]=(cnt[n]||0)+1;if(!lt[n])lt[n]=Date.now();
  funnel('topic_rendered');
  var now=new Date().toISOString().substring(11,23);
  dp.innerHTML='<div class="dh"><span style="color:#0fdfff;font-family:monospace;font-size:11px">'+n+'</span><span style="color:#7a94a4;font-size:11px">'+t+'</span><span style="color:#7a94a4;font-size:11px;margin-left:auto">'+now+'</span></div><div class="db"><pre>'+colorize(msg)+'</pre></div>';
}

var qosTimer=null,gotMsg=false;
function subscribe(n){
  if(sub){try{sub.unsubscribe();}catch(e){}}
  if(qosTimer){clearTimeout(qosTimer);qosTimer=null;}
  active=n;gotMsg=false;renderList();
  if(simulated){
    if(simTimer){clearInterval(simTimer);simTimer=null;}
    renderMsg(n,topics[n],simMsg(n));
    simTimer=setInterval(function(){renderMsg(n,topics[n],simMsg(n));},200);
    return;
  }
  if(!ros)return;
  var t=new ROSLIB.Topic({ros:ros,name:n,messageType:topics[n]||''});
  sub=t;t.subscribe(function(m){gotMsg=true;renderMsg(n,topics[n],m);});
  // Subscribed but silent is ambiguous: dead publisher or QoS mismatch.
  qosTimer=setTimeout(function(){ if(!gotMsg) showGuide('qos'); },6000);
}

// ── Simulated drone mode ────────────────────────────────────────────────────
// The product's value is seeing a topic render data. Requiring WSL + ROS 2 +
// rosbridge before that moment costs three of the five setup steps, and is
// where users leave. This publishes plausible telemetry from the frontend
// alone, so the panel demonstrates itself on a machine with no ROS at all.
var simulated=false, simTimer=null, simT=0;
var SIM_TOPICS={
  '/cmd_vel':'geometry_msgs/msg/Twist',
  '/mavros/imu/data':'sensor_msgs/msg/Imu',
  '/mavros/battery':'sensor_msgs/msg/BatteryState',
  '/mavros/state':'mavros_msgs/msg/State',
  '/tf':'tf2_msgs/msg/TFMessage'
};
function simMsg(n){
  simT+=0.2;
  var s=Math.sin(simT);
  if(n==='/cmd_vel') return {linear:{x:0.5,y:0,z:0},angular:{x:0,y:0,z:0.12*s}};
  if(n==='/mavros/imu/data') return {orientation:{x:0,y:0,z:0.7*s,w:0.71},
      angular_velocity:{x:0.01*s,y:0.002,z:0.001},
      linear_acceleration:{x:0.03,y:-0.01,z:9.79}};
  if(n==='/mavros/battery') return {voltage:12.4,percentage:0.87-simT*0.0001,current:-4.2,temperature:31.5};
  if(n==='/mavros/state') return {connected:true,armed:true,mode:'OFFBOARD',system_status:4};
  return {transforms:[{frame_id:'map',child_frame_id:'base_link'}]};
}
function startSim(){
  simulated=true;
  if(ros){try{ros.close();}catch(e){}ros=null;}
  document.getElementById('bc').style.display='';
  document.getElementById('bd').style.display='none';
  topics={};Object.keys(SIM_TOPICS).forEach(function(k){topics[k]=SIM_TOPICS[k];});
  setS('ok','Simulated — no ROS required');
  renderList();
  subscribe('/cmd_vel');
}
function stopSim(){
  simulated=false;
  if(simTimer){clearInterval(simTimer);simTimer=null;}
}

function connect(){
  var url=document.getElementById('url').value.trim()||'ws://localhost:9090';
  setS('','Connecting…');
  if(!window.ROSLIB){
    var s=document.createElement('script');
    s.src='https://cdnjs.cloudflare.com/ajax/libs/roslibjs/1.3.0/roslib.min.js';
    s.onload=function(){doConnect(url);};
    s.onerror=function(){setS('err','Failed to load roslib');};
    document.head.appendChild(s);
  }else{doConnect(url);}
}

function doConnect(url){
  stopSim();
  ros=new ROSLIB.Ros({url:url});
  ros.on('connection',function(){
    setS('ok','Connected — '+url);
    funnel('rosbridge_connected');
    document.getElementById('bc').style.display='none';
    document.getElementById('bd').style.display='';
    var svc=new ROSLIB.Service({ros:ros,name:'/rosapi/topics',serviceType:'rosapi/Topics'});
    svc.callService(new ROSLIB.ServiceRequest({}),function(r){
      topics={};r.topics.forEach(function(t,i){topics[t]=r.types[i];});renderList();
      if(!r.topics.length) showGuide('no-topics');
    },function(e){setS('err','Topics error: '+e);showGuide('no-topics');});
  });
  ros.on('error',function(e){setS('err','Error: '+(e.message||e));showGuide('failed');});
  ros.on('close',function(){setS('','Disconnected');document.getElementById('bc').style.display='';document.getElementById('bd').style.display='none';topics={};renderList();showGuide('failed');});
}

document.getElementById('bs').onclick=startSim;
document.getElementById('bc').onclick=connect;
document.getElementById('bd').onclick=function(){if(ros)ros.close();};
</script>
</body>
</html>`;
    }
}
