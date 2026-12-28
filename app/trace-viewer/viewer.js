(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const esc = raw => String(raw ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
  const padded = n => String(n).padStart(2,"0");
  const seat = i => "Player " + (i+1);
  const stateText = {playing:"In progress",reflecting:"Postgame reflection",finished:"Complete",paused:"Paused",protocol_forfeit:"Protocol forfeit",truncated:"Truncated"};
  const statusName = s => stateText[s] || String(s ?? "Pending").replaceAll("_"," ");
  const grouped = items => {
    const counts=new Map();
    for(const item of items) counts.set(item,(counts.get(item)||0)+1);
    return [...counts];
  };
  const names = items => grouped(items).map(([name,count])=>count>1?count+" × "+name:name).join(", ");
  function moveTitle(s) {
    const what=names(s.choices);
    if(!what) return s.kind==="trash"?"Trashed no cards":s.kind==="discard"?"Discarded no cards":"Selected no cards";
    if(s.kind==="cleanup")return "Discard top: "+what;
    if(s.kind==="reaction" || /^(end|skip|pass|allow|decline|finish|no )/i.test(what))return what;
    const verb={buy:"Bought",gain:"Gained",treasure:"Played",action:"Played",trash:"Trashed",discard:"Discarded"};
    return (verb[s.kind]??"Selected")+" "+what;
  }
  function art(name) {
    const initials = name.split(" ").map(word => word[0]).join("");
    return '<span aria-hidden="true" class="art">' + esc(initials) + '</span>';
  }
  let catalog=null, data=null, selected=null, index=0, follow=true, tab="kingdom", timer=null;
  let logVersion="", logIndex=-1, returnFocus=null;
  let groups=[], byTurn=new Map(), lastCatalogShape="", outstanding=null, polling=false, loadError="";
  function loadScript(file, done) {
    const tag=document.createElement("script");
    tag.onload=()=>{tag.remove();done(true);}; tag.onerror=()=>{tag.remove();done(false);};
    tag.src="./"+file; document.head.append(tag);
  }
  function message(text="") { $("alert").textContent=text; $("alert").hidden=!text; }
  function notices(){message(loadError || (catalog?.issues?.length ? "A journal could not yet be verified for game "+catalog.issues.join(", ")+". Showing the last verified moves." : ""));}
  function poll() {
    if(polling || document.hidden) return;
    polling=true;
    loadScript("catalog.js?t="+Date.now(),ok=>{
      polling=false;
      if(!ok){loadError="The local trace export is unavailable. Your last loaded replay is still available.";notices();}
    });
  }
  function stopPlay(){if(timer!==null){clearInterval(timer);timer=null;} $("play").textContent="▶";$("play").setAttribute("aria-label","Play replay");}
  function syncGame() {
    const entry=catalog?.games.find(g=>g.number===selected);
    if(!entry || (data?.number===selected && data.version===entry.version))return;
    const key=selected+"/"+entry.version;
    if(outstanding===key)return;
    outstanding=key;
    loadScript("game-"+padded(selected)+".js?v="+encodeURIComponent(entry.version),ok=>{
      if(outstanding===key)outstanding=null;
      if(!ok && selected===entry.number){loadError="Could not load this game. Retrying automatically.";notices();}
    });
  }
  function selectGame(n) {
    stopPlay(); selected=n; data=null;index=0;groups=[];byTurn=new Map();
    $("viewer").hidden=true;$("empty").hidden=false;$("empty").textContent="Loading game "+padded(n)+"…";
    $("games").value=String(n);syncGame();
  }
  function connection() {
    const online=catalog?.watching && Date.now()-catalog.updated<30000;
    $("connection").textContent=online?"Live archive":"Saved archive";
    $("connection").classList.toggle("live",!!online);
  }
  window.DominionReplay={
    catalog(next){
      catalog=next;loadError="";notices();connection();
      const shape=JSON.stringify(next.games.map(g=>[g.number,g.status]));
      if(shape!==lastCatalogShape){lastCatalogShape=shape;$("games").innerHTML=next.games.map(g=>'<option value="'+g.number+'">Game '+padded(g.number)+' · '+esc(statusName(g.status))+'</option>').join("");}
      $("games").disabled=!next.games.length;
      if(!next.games.length){selected=null;data=null;stopPlay();$("viewer").hidden=true;$("empty").hidden=false;$("empty").textContent="Waiting for the first recorded game.";return;}
      const latest=(next.games.findLast(g=>g.steps>0)??next.games.at(-1)).number;
      if(selected===null || (follow && latest!==selected) || !next.games.some(g=>g.number===selected))selectGame(latest);
      else {$("games").value=String(selected);syncGame();}
    },
    game(next){
      if(next.number!==selected || next.version!==catalog?.games.find(g=>g.number===selected)?.version)return;
      const same=data?.number===next.number;
      data=next;byTurn=new Map();groups=[];
      data.steps.forEach((s,i)=>{if(!byTurn.has(s.turn)){byTurn.set(s.turn,[]);groups.push(s.turn);}byTurn.get(s.turn).push(i);});
      index=follow?Math.max(0,data.steps.length-1):same?Math.min(index,Math.max(0,data.steps.length-1)):0;
      $("turns").innerHTML=groups.map(t=>'<option value="'+t+'">Turn '+t+'</option>').join("");
      loadError="";notices();draw();
    }
  };
  function card(name, kind, count, chosen=false) {
    const n=esc(name), rule=catalog.rules[name];
    return '<button type="button" data-card="'+n+'" aria-label="'+n+(kind==="pile"?", "+count+" remaining":", "+count+" in hand")+'" class="'+kind+(chosen?" picked":"")+(kind==="pile"&&!count?" empty-pile":"")+'">'+art(name)+'<span class="card-name">'+n+'</span>'+
      (kind==="pile"?'<span class="cost" title="Cost">'+esc(rule?.cost)+'</span><span class="remaining" title="Remaining">'+count+'</span>':count>1?'<span class="qty">×'+count+'</span>':"")+'</button>';
  }
  function inspectCard(name) {
    const r=catalog?.rules[name];if(!r)return;
    const type=[r.type,r.attack?"Attack":null,r.reaction?"Reaction":null].filter(Boolean).join(" · ");
    $("details").innerHTML=art(name)+'<div class="rule-copy"><small>'+esc(type)+' · Cost '+r.cost+'</small><h2 id="dialogTitle">'+esc(name)+'</h2><p>'+esc(r.text)+'</p></div>';
    const dialog=$("cardDialog");
    returnFocus=document.activeElement;
    if(typeof dialog.showModal==="function")dialog.showModal();
    else {dialog.setAttribute("open","");dialog.classList.add("fallback");dialog.setAttribute("aria-modal","true");document.querySelector("main").inert=true;$("closeCard").focus();}
  }
  function closeCard(){
    const dialog=$("cardDialog");
    if(typeof dialog.close==="function" && !dialog.classList.contains("fallback"))dialog.close();
    else {dialog.removeAttribute("open");dialog.classList.remove("fallback");dialog.removeAttribute("aria-modal");document.querySelector("main").inert=false;returnFocus?.focus();}
  }
  function supply(s){
    const cards=tab==="kingdom"?data.kingdom:Object.keys(s.supply).filter(c=>!data.kingdom.includes(c));
    $("kingdom").setAttribute("aria-pressed",String(tab==="kingdom"));$("base").setAttribute("aria-pressed",String(tab==="base"));
    $("supply").innerHTML=cards.map(c=>card(c,"pile",s.supply[c],["buy","gain"].includes(s.kind)&&s.choices.includes(c))).join("");
  }
  function recapRow(i,name,count){
    return '<button class="action-card'+(i===index?' current':'')+'" data-step="'+i+'" title="Go to move '+(i+1)+'">'+art(name)+'<span><strong>'+esc(name)+(count>1?' ×'+count:'')+'</strong><small>Move '+(i+1)+'</small></span></button>';
  }
  function recap(s,within){
    $("turnOwner").textContent=seat(s.owner)+"’s turn";
    $("recapTitle").textContent="Turn "+s.turn;
    $("recapAt").textContent="Through move "+(index+1);
    const lanes={play:[],buy:[]}, other=[];
    for(const i of within){
      if(i>index)break;
      const step=data.steps[i], events=step.cardEvents??[];
      for(const kind of ["play","buy"]){
        const cards=events.filter(e=>e.kind===kind && e.seat===s.owner).map(e=>e.card);
        for(const [name,n] of grouped(cards))lanes[kind].push(recapRow(i,name,n));
      }
      // Purchases emit a buy and a gain. Only additional gains belong on this line.
      const buys=events.filter(e=>e.kind==="buy").map(e=>e.seat+"/"+e.card);
      for(const e of events.filter(e=>e.kind==="gain")){
        const match=buys.indexOf(e.seat+"/"+e.card);
        if(match>=0)buys.splice(match,1);else other.push(seat(e.seat)+" gained "+e.card);
      }
    }
    const closed=index===within.at(-1) && (s.turn!==groups.at(-1) || !!data.result);
    $("played").innerHTML=lanes.play.join("")||'<span class="lane-empty">'+(closed?"No cards played":"No cards played yet")+'</span>';
    $("bought").innerHTML=lanes.buy.join("")||'<span class="lane-empty">'+(closed?"No purchase":"No purchase yet")+'</span>';
    $("otherGains").hidden=!other.length;$("otherGains").textContent=names(other);
  }
  function gameLog(s){
    const log=$("log"), version=data.number+"/"+data.version, previous=log.scrollTop;
    let current;
    if(logVersion!==version){
      log.innerHTML=groups.map(t=>'<div class="log-turn"><b>Turn '+t+'</b> '+seat(data.steps[byTurn.get(t)[0]].owner)+'</div>'+
        byTurn.get(t).map(i=>{
          const st=data.steps[i], title=moveTitle(st);
          const verb=st.kind==="buy"&&st.cardEvents?.some(e=>e.kind==="buy")?"buy":st.cardEvents?.some(e=>e.kind==="play")?"play":"";
          return '<button class="log-row '+verb+'" data-step="'+i+'"><span class="log-mark">'+(verb==="buy"?'Buy':verb==="play"?'Play':esc(st.kind))+'</span><span>'+esc(title)+'</span><small>#'+(i+1)+'</small></button>';
        }).join("")).join("");
      logVersion=version;log.scrollTop=previous;
    }
    log.querySelector('[aria-current="step"]')?.removeAttribute("aria-current");
    current=log.querySelector('[data-step="'+index+'"]');current?.setAttribute("aria-current","step");
    if(current && logIndex!==data.number+"/"+index){
      const r=current.getBoundingClientRect(), b=log.getBoundingClientRect();
      if(r.bottom>b.bottom)log.scrollTop+=r.bottom-b.bottom+4;
      else if(r.top<b.top+25)log.scrollTop+=r.top-b.top-25;
    }
    logIndex=data.number+"/"+index;
    $("logTurn").textContent="Move "+(index+1)+" / "+data.steps.length;
  }
  function draw(){
    if(!data)return;
    let label="Game "+padded(data.number)+" · "+data.phase+" · "+(data.remote?data.model+" self-play":"Offline replay")+" · "+statusName(data.status);
    if(data.result?.scores?.length===2)label+=" · Final VP "+data.result.scores.join("–");
    else if(data.cause)label+=" · "+data.cause.replaceAll("_"," ");
    $("subtitle").textContent=label;
    const s=data.steps[index]; $("viewer").hidden=!s;$("empty").hidden=!!s;
    if(!s){$("empty").textContent="Waiting for the first executed move.";return;}
    $("follow").setAttribute("aria-pressed",String(follow));$("turns").value=String(s.turn);
    const at=groups.indexOf(s.turn), within=byTurn.get(s.turn);
    $("prevTurn").disabled=at<=0;$("nextTurn").disabled=at>=groups.length-1;
    $("prev").disabled=index===0;$("next").disabled=index>=data.steps.length-1;
    $("play").disabled=data.steps.length<2;
    $("position").textContent="Move "+(index+1)+" / "+data.steps.length;
    $("slider").max=data.steps.length;$("slider").value=index+1;$("slider").setAttribute("aria-valuetext","Move "+(index+1)+", turn "+s.turn);
    recap(s,within);supply(s);
    $("handTitle").textContent=seat(s.actor)+"’s hand";
    $("resources").innerHTML=[[s.actions,"actions"],[s.buys,"buys"],[s.coins,"coins"]].map(([n,k])=>'<span><b>'+n+'</b> '+(n===1?k.slice(0,-1):k)+'</span>').join("");
    $("hand").innerHTML=grouped(s.hand).map(([c,n])=>card(c,"hand-card",n)).join("")||'<span class="no-cards">Empty hand</span>';
    $("zones").innerHTML='<p><strong>In play</strong> '+esc(names(s.inPlay)||"None")+'</p><p><strong>Draw pile</strong> '+s.deckCount+' · <strong>Discard top</strong> '+esc(s.discardTop||"Empty")+' · <strong>Opponent hand</strong> '+s.opponentHandCount+'</p>';
    const existing=$("decision").querySelector("details")?.open || false;
    $("decision").innerHTML='<div class="decision-top"><span class="overline">'+esc(s.kind)+' decision</span><span class="player-tag seat'+s.actor+'"><i></i>'+seat(s.actor)+'</span></div><h2 class="decision-title">'+esc(moveTitle(s))+'</h2><p class="prompt">'+(s.owner!==s.actor?esc(seat(s.owner)+"’s turn · "):"")+esc(s.prompt)+'</p><div class="annotation"><h3>Recorded annotation</h3>'+
      (s.notes.length?s.notes.map(n=>'<p>'+(n.source==="provider_summary"?"Provider summary · ":"")+esc(n.text)+'</p>').join(""):'<p class="quiet">No annotation recorded for this move.</p>')+'</div>'+
      (s.reads.length?'<p class="reads">Memory read · '+esc(s.reads.map(r=>r.name+" v"+r.version).join(", "))+'</p>':"")+
      '<details class="options"'+(existing?" open":"")+'><summary>Legal options ('+s.options.length+')</summary><p>'+esc(s.options.join(" · "))+'</p></details>';
    gameLog(s);
  }
  function move(to,playing=false){
    if(!data?.steps.length)return;
    if(!playing)stopPlay();
    follow=false;index=Math.max(0,Math.min(to,data.steps.length-1));draw();
  }
  function turn(delta){const t=groups[groups.indexOf(data?.steps[index]?.turn)+delta];if(t!==undefined)move(byTurn.get(t).at(-1));}
  function autoplay(){
    if(timer!==null){stopPlay();return;}
    if(!data || data.steps.length<2)return;
    if(index===data.steps.length-1)move(0);else move(index);
    $("play").textContent="Ⅱ";$("play").setAttribute("aria-label","Pause replay");
    timer=setInterval(()=>{if(index<data.steps.length-1)move(index+1,true);if(index>=data.steps.length-1)stopPlay();},1900);
  }
  $("prevTurn").onclick=()=>turn(-1);$("nextTurn").onclick=()=>turn(1);
  $("prev").onclick=()=>move(index-1);$("next").onclick=()=>move(index+1);$("play").onclick=autoplay;
  $("slider").oninput=e=>move(Number(e.target.value)-1);
  $("turns").onchange=e=>move(byTurn.get(Number(e.target.value)).at(-1));
  $("games").onchange=e=>{follow=false;selectGame(Number(e.target.value));};
  $("follow").onclick=()=>{stopPlay();follow=!follow;const latest=(catalog.games.findLast(g=>g.steps>0)??catalog.games.at(-1)).number;
    if(follow && latest!==selected)selectGame(latest);else{if(follow)index=data.steps.length-1;draw();}};
  for(const id of ["kingdom","base"])$(id).onclick=()=>{tab=id;supply(data.steps[index]);};
  $("viewer").onclick=e=>{const item=e.target.closest("[data-card],[data-step]");if(item?.dataset.card)inspectCard(item.dataset.card);else if(item?.dataset.step!==undefined)move(Number(item.dataset.step));};
  $("closeCard").onclick=closeCard;
  $("cardDialog").onclick=e=>{if(e.target===$("cardDialog"))closeCard();};
  document.addEventListener("keydown",e=>{
    if($("cardDialog").open && e.key==="Escape"){closeCard();return;}
    if(!data?.steps.length || $("cardDialog").open || e.altKey || e.ctrlKey || e.metaKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName))return;
    if(e.key==="ArrowLeft"||e.key==="ArrowRight"){e.preventDefault();const delta=e.key==="ArrowLeft"?-1:1;e.shiftKey?turn(delta):move(index+delta);}
    else if(e.key==="Home"||e.key==="End"){e.preventDefault();move(e.key==="Home"?0:data.steps.length-1);}
  });
  document.addEventListener("visibilitychange",()=>{if(document.hidden)stopPlay();else poll();});
  const full=$("fullScreen");
  if(document.fullscreenEnabled && document.documentElement.requestFullscreen){
    full.hidden=false;
    full.onclick=async()=>{
      try{
        if(document.fullscreenElement)await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
      }catch{message("The browser could not enter full screen.");}
    };
    document.addEventListener("fullscreenchange",()=>{
      full.setAttribute("aria-pressed",String(!!document.fullscreenElement));
      full.textContent=document.fullscreenElement?"Exit full screen":"Full screen";
    });
  }
  poll();setInterval(()=>{connection();poll();},3000);
})();
