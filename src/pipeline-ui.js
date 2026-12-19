(() => {
  const names = ["extract_translate", "remove", "typeset", "layout"];
  const labels = ["စာသားရှာဖွေခြင်း + မြန်မာဘာသာပြန်ခြင်း", "မူရင်းစာသားဖယ်ရှားခြင်း", "မြန်မာစာထည့်ခြင်း", "လွတ်လပ်စွာ စာသားနေရာချခြင်း"];
  const stageNumbers = [1, 2, 3, 4];
  const visibleStages = ["extract_translate", "layout"];
  const visibleStageLabels = { extract_translate: "Auto Processing · OCR + Translation + Clean + Typeset", layout: "Manual Review · Free Edit" };
  const $ = id => document.getElementById(id);
  const list = $("pipeline-stage-list");
  if (!list) return;

  let current = "extract_translate";
  let history = {};
  const pageHistories = new Map();
  let importRecord = null;
  let pages = [];
  let pageIndex = 0;
  let running = false;
  let paused = false;
  let stopRequested = false;
  let renderedPages = [];
  let selectedExportPath = "";
  let selectedExportFormat = "";
  const chapter = () => $("pipeline-chapter").value.trim();
  let activeChapterId = "";
  const projectId = () => window.__comicSelectedProjectId;
  const api = window.comicTranslator.apiBaseUrl;
  const pageChapter = index => activeChapterId + "::page-" + String(index + 1).padStart(5, "0");
  const historyKey = index => String(projectId()) + "::" + pageChapter(index);
  const page = () => pages[pageIndex] || null;
  const statusNames = { pending: "မစရသေး", completed: "ပြီးပါပြီ", reviewed: "ပြင်ဆင်ပြီး", failed: "အမှားရှိ" };

  function json(value) { return JSON.stringify(value ?? {}, null, 2); }
  function parseEditor(id) {
    try { return JSON.parse($(id).value || "{}"); }
    catch { throw new Error("JSON ပုံစံ မမှန်ပါ။"); }
  }
  function message(text, error = false) {
    $("pipeline-message").textContent = text;
    $("pipeline-message").style.color = error ? "#e0a18e" : "#a8aeb9";
    $("process-status").textContent = text;
  }
  function progress(done, total, status, stage, pageNo) {
    const percent = total ? Math.min(100, Math.round(done / total * 100)) : 0;
    $("process-progress").style.width = percent + "%";
    $("process-percent").textContent = percent + "%";
    $("process-status").textContent = status;
    $("process-step").textContent = "အဆင့် — " + (stage || "မစရသေး");
    $("process-page").textContent = "စာမျက်နှာ " + (pageNo || (pages.length ? pageIndex + 1 : "—")) + " / " + (pages.length || "—");
  }
  async function request(path, options = {}) {
    const response = await fetch(api + path, {
      ...options,
      headers: { ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }), ...(options.headers || {}) }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.detail || "လုပ်ဆောင်မှု မအောင်မြင်ပါ။");
    return body;
  }
  async function loadChapters(preferredId = "") {
    const result = await request("/api/v1/projects/" + encodeURIComponent(projectId()) + "/chapters");
    const select = $("pipeline-chapter");
    const chapters = result.chapters || [];
    select.replaceChildren();
    chapters.forEach(item => {
      const option = document.createElement("option");
      option.value = item.id;
      option.dataset.chapterNumber = item.chapter_number;
      option.textContent = "Chapter " + item.chapter_number + " · " + (item.title || "Untitled");
      select.append(option);
    });
    if (preferredId && chapters.some(item => item.id === preferredId)) select.value = preferredId;
    else if (chapters.length) select.selectedIndex = 0;
    return chapters;
  }
  async function createChapter(title, chapterNumber = "") {
    const result = await request("/api/v1/projects/" + encodeURIComponent(projectId()) + "/chapters", {
      method: "POST", body: JSON.stringify({ title, chapter_number: chapterNumber || undefined })
    });
    await loadChapters(result.chapter.id);
    activeChapterId = chapter();
    pageIndex = 0;
    history = {}; pages = []; importRecord = null;
    await loadImport();
    updatePageNavigation();
    return result.chapter;
  }

  // Create an empty chapter immediately; prompt() is unreliable in the packaged desktop app.
  const addChapterButton = $("add-chapter");
  if (addChapterButton) addChapterButton.addEventListener("click", async () => {
    if (running) return;
    addChapterButton.disabled = true;
    try {
      const chapterNumbers = [...$("pipeline-chapter").options]
        .map(option => Number(option.dataset.chapterNumber))
        .filter(value => Number.isFinite(value));
      const nextNumber = String(chapterNumbers.length ? Math.floor(Math.max(...chapterNumbers)) + 1 : 1);
      const created = await createChapter("Chapter " + nextNumber, nextNumber);
      current = "extract_translate";
      pageIndex = 0;
      pageHistories.clear();
      stageDrafts.clear();
      showCurrent();
      updatePageNavigation();
      message("Chapter " + created.chapter_number + " အသစ်ဖန်တီးပြီးပါပြီ။ ဒီအခန်းကို ရွေးထားပါတယ်။ အခု ပုံတွေ Import လုပ်နိုင်ပါပြီ။");
    } catch (error) {
      message("Chapter အသစ် ဖန်တီးမရပါ — " + error.message, true);
    } finally {
      addChapterButton.disabled = false;
    }
  });
  async function loadImport() {
    const result = await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
      "/pipeline?chapter_id=" + encodeURIComponent(chapter()));
    const record = (result.stages || []).find(item => item.name === "import");
    importRecord = record && record.output?.pages?.length ? record : null;
    pages = importRecord?.output?.pages || [];
    if (pageIndex >= pages.length) pageIndex = Math.max(0, pages.length - 1);
    updatePageNavigation();
  }
  async function loadPageHistory() {
    history = {};
    if (!page()) return;
    const cached = pageHistories.get(historyKey(pageIndex));
    if (cached) { history = { ...cached }; return; }
    const result = await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
      "/pipeline?chapter_id=" + encodeURIComponent(pageChapter(pageIndex)));
    for (const item of result.stages || []) history[item.name] = item;
    history.extract_translate = history.extract_translate || combineHistory(history.extract, history.translate);
    pageHistories.set(historyKey(pageIndex), { ...history });
  }
  function renderStages() {
    list.innerHTML = "";
    visibleStages.forEach((stage, index) => {
      const item = stage === "extract_translate" ? (history.typeset || history.remove || history.extract_translate || {}) : (history.layout || {});
      const displayNumber = stage === "extract_translate" ? "01" : "04";
      const button = document.createElement("button");
      button.className = "pipeline-stage" + (stage === current ? " active" : "");
      const status = item.status || "pending";
      button.innerHTML = '<span class="pipeline-stage-number">' + displayNumber +
        '</span><span class="pipeline-stage-title"></span><small class="pipeline-stage-status"></small>';
      button.querySelector(".pipeline-stage-title").textContent = visibleStageLabels[stage];
      button.querySelector(".pipeline-stage-status").textContent = statusNames[status] || status;
      button.dataset.status = status;
      button.disabled = running;
      button.addEventListener("click", () => selectStage(stage));
      list.append(button);
    });
  }
  function imagePath(value) {
    if (!value || typeof value !== "object") return "";
    return value.image_path || value.cleaned_image_path || value.pages?.[0]?.image_path || "";
  }
  async function setPreview(imageId, emptyId, path, emptyText) {
    const image = $(imageId);
    const empty = $(emptyId);
    const requestId = String(Number(image.dataset.previewRequest || 0) + 1);
    image.dataset.previewRequest = requestId;
    if (!path || !projectId()) {
      image.hidden = true;
      image.removeAttribute("src");
      if (image.dataset.previewObjectUrl) URL.revokeObjectURL(image.dataset.previewObjectUrl);
      image.dataset.previewObjectUrl = "";
      empty.hidden = false;
      empty.textContent = emptyText;
      return;
    }
    empty.hidden = false;
    empty.textContent = "ပုံ Preview ကို ဖွင့်နေသည်…";
    try {
      const url = api + "/api/v1/projects/" + encodeURIComponent(projectId()) +
        "/image?path=" + encodeURIComponent(path) + "&v=" + Date.now();
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.detail || ("HTTP " + response.status));
      }
      const blob = await response.blob();
      if (image.dataset.previewRequest !== requestId) return;
      const objectUrl = URL.createObjectURL(blob);
      if (image.dataset.previewObjectUrl) URL.revokeObjectURL(image.dataset.previewObjectUrl);
      image.dataset.previewObjectUrl = objectUrl;
      image.style.width = "auto";
      image.style.height = "100%";
      image.style.maxWidth = "100%";
      image.style.maxHeight = "100%";
      image.style.transform = "none";
      image.onload = () => { if (imageId === "pipeline-output-image") renderDraggableBubbles(); };
      image.src = objectUrl;
      image.hidden = false;
      empty.hidden = true;
    } catch (error) {
      if (image.dataset.previewRequest !== requestId) return;
      image.hidden = true;
      empty.hidden = false;
      empty.textContent = "Preview မဖွင့်နိုင်ပါ — " + error.message;
    }
  }
  const zoomLevels = { input: 1, output: 1 };
  function setZoom(target, value) {
    zoomLevels[target] = Math.max(0.25, Math.min(4, value));
    const image = $(target === "input" ? "pipeline-input-image" : "pipeline-output-image");
    const viewport = $(target + "-zoom-viewport");
    if (zoomLevels[target] === 1) {
      image.style.width = "auto";
      image.style.height = "100%";
      image.style.maxWidth = "100%";
      image.style.maxHeight = "100%";
      image.style.transform = "none";
      if (viewport) viewport.style.overflow = "hidden";
    } else {
      image.style.width = (100 * zoomLevels[target]) + "%";
      image.style.height = "auto";
      image.style.maxWidth = "none";
      image.style.maxHeight = "none";
      image.style.transform = "none";
      if (viewport) viewport.style.overflow = "auto";
    }
    $("" + target + "-zoom-label").textContent = Math.round(zoomLevels[target] * 100) + "%";
    if (target === "output" && current === "layout") renderDraggableBubbles();
  }
  function renderManualEditors() {
    let output = {};
    try { output = parseEditor("pipeline-output"); } catch {}
    const typesetPanel = $("typeset-settings-panel");
    if (typesetPanel) typesetPanel.hidden = current !== "layout";
    if (current === "extract") {
      const regions = Array.isArray(output.regions) ? output.regions : [];
      const host = $("extract-text-editor");
      host.replaceChildren();
      if (!regions.length) host.textContent = "OCR ရလဒ်မရှိသေးပါ။ အဆင့် ၁ ကို Run လုပ်ပါ။";
      regions.forEach((region, index) => {
        const wrap = document.createElement("label");
        wrap.className = "manual-text-row";
        const title = document.createElement("span");
        title.textContent = "စာသား " + (index + 1) + " · " + (region.kind || "region");
        const area = document.createElement("textarea");
        area.value = region.text || "";
        area.rows = 2;
        area.addEventListener("input", () => {
          regions[index].text = area.value;
          $("pipeline-output").value = json(output);
        });
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "manual-text-delete";
        remove.textContent = "စာသားအပိုင်း ဖျက်ရန်";
        remove.title = "ဒီ OCR စာသားအပိုင်းကိုသာ ဖယ်ရှားမည်";
        remove.addEventListener("click", () => {
          regions.splice(index, 1);
          $("pipeline-output").value = json(output);
          renderManualEditors();
          if (current === "extract") updatePreviews();
          
        });
        wrap.append(title, area, remove);
        host.append(wrap);
      });
    }
    if (current === "translate") {
      const translations = Array.isArray(output.translations) ? output.translations : [];
      const host = $("translation-text-editor");
      host.replaceChildren();
      if (!translations.length) host.textContent = "ဘာသာပြန်ရလဒ် မရှိသေးပါ။ အဆင့် ၃ ကို Run လုပ်ပါ။";
      translations.forEach((entry, index) => {
        const wrap = document.createElement("label");
        wrap.className = "manual-text-row";
        const title = document.createElement("span");
        title.textContent = "ဘာသာပြန် " + (index + 1) + " · ID " + (entry.id || index + 1);
        const area = document.createElement("textarea");
        area.value = entry.text || "";
        area.rows = 3;
        area.addEventListener("input", () => {
          translations[index].text = area.value;
          $("pipeline-output").value = json(output);
        });
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "manual-text-delete";
        remove.textContent = "ဘာသာပြန်စာသား ဖျက်ရန်";
        remove.title = "ဒီဘာသာပြန်စာသားအပိုင်းကိုသာ ဖယ်ရှားမည်";
        remove.addEventListener("click", () => {
          translations.splice(index, 1);
          $("pipeline-output").value = json(output);
          renderManualEditors();
          if (current === "translate") updatePreviews();
          
        });
        wrap.append(title, area, remove);
        host.append(wrap);
      });
    }
  }

  let studioSelectedId = "";
  let studioUndo = [], studioRedo = [];
  function studioInput() { try { return parseEditor("pipeline-input"); } catch { return {}; } }
  function studioSaveSnapshot() {
    studioUndo.push(json(studioInput()));
    if (studioUndo.length > 40) studioUndo.shift();
    studioRedo = [];
    $("studio-undo").disabled = !studioUndo.length;
    $("studio-redo").disabled = true;
  }
  function studioRestore(snapshot) {
    $("pipeline-input").value = snapshot;
    renderStudioPairs();
    renderDraggableBubbles();
    renderBubbleGeometry();
  }
  function studioHistory(direction) {
    const from = direction === "undo" ? studioUndo : studioRedo;
    const to = direction === "undo" ? studioRedo : studioUndo;
    if (!from.length) return;
    to.push(json(studioInput()));
    studioRestore(from.pop());
    $("studio-undo").disabled = !studioUndo.length;
    $("studio-redo").disabled = !studioRedo.length;
  }
  function studioPairs() {
    const input = studioInput();
    const regions = Array.isArray(input.regions) ? input.regions : [];
    return regions.map((r, i) => { const id=String(r.bubble_id||r.id||i+1); return {region:r,id,sourceText:r.text||"",translationText:r.translated_text||""}; });
  }
  function studioSelect(id, refreshOverlay = true) {
    studioSelectedId = String(id);
    const pair = studioPairs().find(p => p.id === studioSelectedId);
    if (!pair) return;
    $("studio-selected-label").textContent = "ID " + pair.id;
    $("studio-source-text").value = pair.sourceText;
    $("studio-translation-text").value = pair.translationText;
    $("studio-font-family").value = $("typeset-font-family").value;
    $("studio-font-size").value = $("typeset-font-size").value;
    if ($("studio-delete-pair")) $("studio-delete-pair").disabled = false;
    renderStudioPairs();
    if (refreshOverlay) renderDraggableBubbles();
  }
  function renderStudioPairs() {
    const host = $("studio-pair-list");
    if (!host) return;
    const pairs = studioPairs();
    $("studio-pair-count").textContent = String(pairs.length);
    // Keep a real pair selected whenever a page opens, so the editor is never
    // left blank while translated text is available.
    const selectedPair = pairs.find(pair => pair.id === studioSelectedId) || pairs[0] || null;
    studioSelectedId = selectedPair ? selectedPair.id : "";
    if (selectedPair) {
      $("studio-selected-label").textContent = "ID " + selectedPair.id;
      $("studio-source-text").value = selectedPair.sourceText;
      $("studio-translation-text").value = selectedPair.translationText;
    } else {
      $("studio-selected-label").textContent = "မရွေးရသေးပါ";
      $("studio-source-text").value = "";
      $("studio-translation-text").value = "";
    }
    host.replaceChildren();
    const add=document.createElement("button"); add.type="button"; add.className="studio-add-pair"; add.textContent="+ စာသားအတွဲအသစ်ထည့်ရန်"; add.addEventListener("click",addStudioPair); host.append(add);
    if (!pairs.length) { const empty=document.createElement("p"); empty.className="studio-empty"; empty.textContent="စာသားအတွဲမရှိသေးပါ။"; host.append(empty); return; }
    if ($("studio-delete-pair")) $("studio-delete-pair").disabled = !pairs.some(pair => pair.id === studioSelectedId);
    pairs.forEach((pair, i) => {
      const card = document.createElement("button");
      card.type = "button"; card.className = "studio-pair" + (pair.id === studioSelectedId ? " selected" : "");
      card.draggable = true; card.dataset.regionId = pair.id;
      const head = document.createElement("strong"); head.textContent = "စာသား " + (i+1);
      const source = document.createElement("span"); source.textContent = pair.sourceText || "(မူရင်းစာသား မရှိ)";
      const translated = document.createElement("span"); translated.textContent = pair.translationText || "(ဘာသာပြန် မရှိ)";
      card.append(head, source, translated);
      const del=document.createElement("span"); del.className="studio-pair-delete"; del.textContent="အတွဲဖျက်ရန်"; del.addEventListener("click",e=>{e.stopPropagation();deleteStudioPair(pair.id)}); card.append(del);
      card.addEventListener("click", () => studioSelect(pair.id));
      card.addEventListener("dragstart", e => { e.dataTransfer.setData("text/plain", pair.id); studioSelectedId=pair.id; $("studio-selected-label").textContent="ID "+pair.id; $("studio-source-text").value=pair.sourceText; $("studio-translation-text").value=pair.translationText; });
      host.append(card);
    });
  }

  function combineHistory(extractRun, translateRun) {
    if (!extractRun?.output?.regions?.length) return null;
    const translations=Array.isArray(translateRun?.output?.translations)?translateRun.output.translations:[];
    const grouped=new Map();
    extractRun.output.regions.forEach((r,i)=>{
      const rid=String(r.id||i+1),id=String(r.bubble_id||("region-"+rid));
      if(!grouped.has(id))grouped.set(id,{...r,id,bubble_id:id,x:Number(r.bubble_x??r.x??0),y:Number(r.bubble_y??r.y??0),width:Number(r.bubble_width??r.width??120),height:Number(r.bubble_height??r.height??60),translated_text:""});
      else {const group=grouped.get(id),line=String(r.text||"").trim();if(line&&!group.text.split("\n").includes(line))group.text=[group.text,line].filter(Boolean).join("\n");}
    });
    const bubbles=[...grouped.values()];
    const textOf=t=>String(t?.text??t?.translated_text??t?.translation??t?.value??"").trim();
    const byId=new Map(translations.map(t=>[String(t.id??t.bubble_id??t.region_id??""),textOf(t)]).filter(([id,value])=>id&&value));
    bubbles.forEach((bubble,index)=>{
      // Gemini should preserve ids; positional fallback keeps a valid returned
      // translation attached when a model changes only the id representation.
      const exact=byId.get(String(bubble.id))||byId.get(String(bubble.bubble_id));
      const positional=textOf(translations[index]);
      bubble.translated_text=exact||positional||"";
    });
    const output={image_path:extractRun.output.image_path,width:extractRun.output.width,height:extractRun.output.height,regions:bubbles,translations};
    return {stage:"extract_translate",status:translateRun?.status||extractRun.status||"completed",input:{image_path:extractRun.input?.image_path||"",regions:output.regions},output,manual:false};
  }
  function addStudioPair(){if(current!=="extract_translate"&&current!=="layout")return;const input=studioInput();input.regions=Array.isArray(input.regions)?input.regions:[];const id="manual-"+Date.now(),w=Number(history.extract?.output?.width||input.width||800),h=Number(history.extract?.output?.height||input.height||1200),bw=Math.max(100,Math.round(w*.7)),bh=Math.max(60,Math.round(h*.08));input.regions.push({id,bubble_id:id,text:"",translated_text:"",x:Math.round(w*.15),y:Math.round(h*.15),width:bw,height:bh,bubble_x:Math.round(w*.15),bubble_y:Math.round(h*.15),bubble_width:bw,bubble_height:bh,font_scale:1,kind:"dialogue"});studioSaveSnapshot();$("pipeline-input").value=json(input);rememberStageDraft(current);studioSelect(id);renderStudioPairs();renderDraggableBubbles()}
  function deleteStudioPair(id){const input=studioInput();input.regions=(input.regions||[]).filter(r=>String(r.bubble_id||r.id)!==String(id));studioSaveSnapshot();$("pipeline-input").value=json(input);rememberStageDraft(current);studioSelectedId="";$("studio-selected-label").textContent="မရွေးရသေးပါ";$("studio-source-text").value="";$("studio-translation-text").value="";if($("studio-delete-pair"))$("studio-delete-pair").disabled=true;renderStudioPairs();renderDraggableBubbles()}
  async function runCombinedStage(input, options={}){const cid=pageChapter(pageIndex);const total=options.total||1,done=options.done||0;const stageLabel=labels[0];progress(done+0.5,total,"OCR စာသားတွေကို ရှာဖွေနေသည်…",stageLabel,pageIndex+1);message("အဆင့် ၁ — OCR စာသားရှာဖွေနေသည်…");const a=await request("/api/v1/projects/"+encodeURIComponent(projectId())+"/pipeline/extract/run?chapter_id="+encodeURIComponent(cid),{method:"POST",body:JSON.stringify({input:{image_path:input.image_path||page()?.image_path||""},persist:Boolean(options.persist)})});history.extract=a.run;pageHistories.set(historyKey(pageIndex),{...history});progress(done+0.9,total,"OCR ပြီးပါပြီ။ မြန်မာဘာသာပြန်နေသည်…",stageLabel,pageIndex+1);message("အဆင့် ၁ — မြန်မာဘာသာပြန်နေသည်…");const b=await request("/api/v1/projects/"+encodeURIComponent(projectId())+"/pipeline/translate/run?chapter_id="+encodeURIComponent(cid),{method:"POST",body:JSON.stringify({input:{image_path:a.run.output.image_path,regions:a.run.output.regions},persist:Boolean(options.persist)})});history.translate=b.run;const combined=combineHistory(a.run,b.run);history.extract_translate=combined;for(const downstream of ["remove","typeset","layout"])delete history[downstream];for(const downstream of ["remove","typeset","layout"])stageDrafts.delete(draftKey(downstream));pageHistories.set(historyKey(pageIndex),{...history});const edit={image_path:combined.output.image_path,regions:combined.output.regions.map(r=>({...r}))};$("pipeline-input").value=json(edit);$("pipeline-output").value=json(combined.output);stageDrafts.set(draftKey("extract_translate"),{input:edit,output:combined.output});renderStages();renderStudioPairs();updatePreviews();progress(done+1,total,"စာသားရှာဖွေခြင်းနှင့် ဘာသာပြန်ခြင်း ပြီးပါပြီ။",stageLabel,pageIndex+1);message("အဆင့် ၁ ပြီးပါပြီ။");return combined.output}
  async function saveProject(){
    // Capture current edits only after the user explicitly presses Save.
    rememberStageDraft(current);
    pageHistories.set(historyKey(pageIndex), { ...history });
    const originalIndex=pageIndex, originalHistory=history;
    for(let i=0;i<pages.length;i++){
      pageIndex=i;
      let records={...(pageHistories.get(historyKey(i))||{})};
      let pairDraft=stageDrafts.get(draftKey("extract_translate",i));
      if(i===originalIndex && current==="extract_translate") pairDraft={input:parseEditor("pipeline-input")};
      if(pairDraft?.input && Array.isArray(pairDraft.input.regions)){
        const regions=pairDraft.input.regions;
        const output={...(records.extract_translate?.output||{}),image_path:pairDraft.input.image_path||pages[i]?.image_path||"",regions,
          translations:regions.map(r=>({id:String(r.bubble_id||r.id||""),text:String(r.translated_text||""),kind:r.kind||"dialogue"}))};
        records.extract_translate={stage:"extract_translate",status:"reviewed",input:pairDraft.input,output,manual:true};
        if(records.typeset?.output?.image_path){
          const input={...(records.typeset.input||{}),image_path:records.remove?.output?.image_path||records.extract?.output?.image_path||pairDraft.input.image_path,regions:regions.map(r=>({...r}))};
          const result=await request("/api/v1/projects/"+encodeURIComponent(projectId())+"/pipeline/typeset/run?chapter_id="+encodeURIComponent(pageChapter(i)),{method:"POST",body:JSON.stringify({input})});
          records.typeset=result.run;
        }
      }
      let layoutDraft=stageDrafts.get(draftKey("layout",i));
      if(i===originalIndex && current==="layout") layoutDraft={input:parseEditor("pipeline-input")};
      if(layoutDraft?.input?.regions?.length){
        let input={...layoutDraft.input};
        if(pairDraft?.input?.regions){const byId=new Map(pairDraft.input.regions.map(r=>[String(r.bubble_id||r.id),r]));input.regions=input.regions.map(r=>({...r,translated_text:byId.get(String(r.bubble_id||r.id))?.translated_text??r.translated_text}));}
        const result=await request("/api/v1/projects/"+encodeURIComponent(projectId())+"/pipeline/layout/run?chapter_id="+encodeURIComponent(pageChapter(i)),{method:"POST",body:JSON.stringify({input})});
        records.layout=result.run;
      }
      pageHistories.set(historyKey(i),records);
      for(const stage of ["extract","translate","extract_translate","remove","typeset","layout"]){
        const record=records[stage];
        if(!record?.output) continue;
        await request("/api/v1/projects/"+encodeURIComponent(projectId())+"/pipeline/"+stage+"/output?chapter_id="+encodeURIComponent(pageChapter(i)),{
          method:"PUT",body:JSON.stringify({input:record.input||{},output:record.output})
        });
      }
    }
    pageIndex=originalIndex;
    history=pageHistories.get(historyKey(pageIndex))||originalHistory;
    const input=await exportInput();
    if(!input.pages.length) throw new Error("Save လုပ်ရန် Typeset ပြီးသော စာမျက်နှာ မရှိသေးပါ။");
    const output=await runStage("export",{input,silent:false});
    showExportLink(output);
    showCurrent();
    message("Project တစ်ခုလုံးကို ကိုယ်တိုင် Save / Export လုပ်ပြီးပါပြီ။");
  }
  function studioUpdateText(field, value) {
    const input = studioInput();
    const region = (input.regions || []).find((r, i) => String(r.bubble_id || r.id || i + 1) === studioSelectedId);
    if (!region) return;
    studioSaveSnapshot();
    if (field === "source") region.text = value;
    else region.translated_text = value;
    $("pipeline-input").value = json(input);
    rememberStageDraft(current);
    renderStudioPairs();
    renderDraggableBubbles();
  }
  function loadStudioFonts() {
    const source = $("typeset-font-family"), target = $("studio-font-family"), project = $("project-font-family");
    if (!source || !target) return;
    const options = [...source.options].map(o => ({value:o.value,label:o.textContent}));
    [target, project].filter(Boolean).forEach(select => {
      const wanted = select.value || source.value;
      select.replaceChildren();
      options.forEach(item => { const option=document.createElement("option"); option.value=item.value; option.textContent=item.label; select.append(option); });
      if (options.some(o => o.value === wanted)) select.value = wanted;
      else if (options.some(o => o.value === "Noto Sans Myanmar")) select.value = "Noto Sans Myanmar";
    });
  }
  function renderDraggableBubbles() {
    const overlay = $("typeset-drag-overlay"), image = $("pipeline-output-image");
    if (!overlay || !image) return;
    overlay.replaceChildren();
    if (current !== "layout" || !image.naturalWidth || !image.clientWidth || !image.clientHeight) {
      overlay.hidden = true; return;
    }
    let input = {};
    try { input = parseEditor("pipeline-input"); } catch {}
    const regions = Array.isArray(input.regions) ? input.regions : [];
    if (!regions.length) { overlay.hidden = true; return; }
    // Keep the editable layer aligned with the image itself. The image can
    // be centered and resized when the app is snapped or maximized.
    const viewport = $("output-zoom-viewport");
    const imageRect = image.getBoundingClientRect();
    const viewportRect = viewport.getBoundingClientRect();
    // Match the actual bitmap area inside an object-fit:contain image element.
    // The image element may be letterboxed; using clientWidth alone misaligns
    // bubble overlays on tall comic pages.
    const scale = Math.min(image.clientWidth / image.naturalWidth, image.clientHeight / image.naturalHeight);
    const renderedWidth = image.naturalWidth * scale;
    const renderedHeight = image.naturalHeight * scale;
    const imageOffsetX = (image.clientWidth - renderedWidth) / 2;
    const imageOffsetY = (image.clientHeight - renderedHeight) / 2;
    overlay.style.left = (imageRect.left - viewportRect.left + viewport.scrollLeft + imageOffsetX) + "px";
    overlay.style.top = (imageRect.top - viewportRect.top + viewport.scrollTop + imageOffsetY) + "px";
    overlay.style.width = renderedWidth + "px";
    overlay.style.height = renderedHeight + "px";
    overlay.hidden = false;
    regions.forEach(region => {
      if (!region.translated_text) return;
      const box = document.createElement("div");
      box.className = "typeset-drag-box free-layout-box";
      // Show the real Myanmar translation in the editable box. The clean
      // image is underneath, so this text remains visible and can be edited.
      const translatedText = String(region.translated_text || "").trim();
      if (!translatedText) return;
      box.textContent = translatedText;
      box.setAttribute("aria-label", translatedText);
      box.title = "စာသားကို ရွေးရန်၊ ဆွဲရွှေ့ရန်၊ ထောင့်လက်ကိုင်ဖြင့် အရွယ်ပြောင်းရန်";
      box.dataset.regionId = String(region.bubble_id || region.id || "");
      if (box.dataset.regionId === studioSelectedId) box.classList.add("selected");
      box.style.left = (Number(region.x || 0) * scale) + "px";
      box.style.top = (Number(region.y || 0) * scale) + "px";
      box.style.width = Math.max(24, Number(region.width || 0) * scale) + "px";
      box.style.height = Math.max(22, Number(region.height || 0) * scale) + "px";
      box.style.display = "flex";
      // Match export's bitmap-coordinate box model exactly.
      box.style.boxSizing = "border-box";
      box.style.alignItems = "center";
      box.style.justifyContent = "center";
      const alignment = input.alignment || "center";
      box.style.textAlign = alignment;
      box.style.justifyContent = alignment === "left" ? "flex-start" : (alignment === "right" ? "flex-end" : "center");
      box.style.whiteSpace = "pre-wrap";
      box.style.overflowWrap = "normal";
      box.style.wordBreak = "keep-all";
      box.style.overflow = "hidden";
      box.style.padding = Math.max(1, 3 * scale) + "px";
      box.style.lineHeight = String(Math.max(1, Number(input.line_spacing || 1)));
      box.style.fontFamily = region.font_family || input.font_family || $("typeset-font-family")?.value || "Noto Sans Myanmar";
      box.style.fontSize = Math.max(8, Math.min(48, Number(region.font_size || input.font_size || $("typeset-font-size")?.value || 42) * scale * Number(region.font_scale || 1))) + "px";
      box.style.color = region.text_color || input.text_color || "#171717";
      const outline = region.outline_color || input.outline_color || "#ffffff";
      box.style.textShadow = "-1px 0 " + outline + ", 1px 0 " + outline + ", 0 -1px " + outline + ", 0 1px " + outline;
      box.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.preventDefault();
        studioSelect(box.dataset.regionId, false);
        box.classList.add("selected");
        const resizing = event.target.classList.contains("studio-resize-handle");
        studioSaveSnapshot();
        box.setPointerCapture(event.pointerId);
        const sx = event.clientX, sy = event.clientY;
        const ox = Number(region.x || 0), oy = Number(region.y || 0);
        const ow = Number(region.width || 0), oh = Number(region.height || 0);
        const originalFontScale = Number(region.font_scale || 1);
        const move = e => {
          if (resizing) {
            // Resize uniformly so the text's line layout stays proportional.
            const dx = (e.clientX - sx) / scale;
            const dy = (e.clientY - sy) / scale;
            const widthChange = dx / Math.max(1, ow), heightChange = dy / Math.max(1, oh);
            const factor = Math.max(0.15, Math.min(8, 1 + (Math.abs(widthChange) >= Math.abs(heightChange) ? widthChange : heightChange)));
            region.width = Math.max(24, Math.round(ow * factor));
            region.height = Math.max(22, Math.round(oh * factor));
            region.font_scale = Math.max(0.15, Math.min(8, originalFontScale * factor));
            box.style.width = (region.width * scale) + "px";
            box.style.height = (region.height * scale) + "px";
            box.style.fontSize = Math.max(8, Math.min(48, Number(input.font_size || $("typeset-font-size")?.value || 42) * scale * region.font_scale)) + "px";
          } else {
            region.x = Math.max(0, Math.round(ox + (e.clientX - sx) / scale));
            region.y = Math.max(0, Math.round(oy + (e.clientY - sy) / scale));
            box.style.left = (region.x * scale) + "px";
            box.style.top = (region.y * scale) + "px";
          }
        };
        const finish = () => {
          box.removeEventListener("pointermove", move);
          box.removeEventListener("pointerup", finish);
          box.removeEventListener("pointercancel", finish);
          $("pipeline-input").value = json(input);
          rememberStageDraft("layout");
          renderStudioPairs();
          renderBubbleGeometry();
          // Keep drag/resize interactive without replacing the image element.
          // The current input is kept in the page draft and rendered by Save/Export.
          renderDraggableBubbles();
        };
        box.addEventListener("pointermove", move);
        box.addEventListener("pointerup", finish);
        box.addEventListener("pointercancel", finish);
      });
      const handle = document.createElement("span");
      handle.className = "studio-resize-handle";
      box.append(handle);
      overlay.append(box);
    });
  }
  function renderBubbleGeometry() {
    const host = $("bubble-geometry-list");
    if (!host) return;
    let input = {};
    try { input = parseEditor("pipeline-input"); } catch {}
    const regions = Array.isArray(input.regions) ? input.regions : [];
    host.replaceChildren();
    if (!regions.length) {
      host.textContent = "Bubble အချက်အလက် မရှိသေးပါ။ အဆင့် ၁ မှ OCR လုပ်ပြီး အဆင့် ၃ ဘာသာပြန်ပါ။";
      return;
    }
    regions.forEach((region, index) => {
      const card = document.createElement("div");
      card.className = "bubble-geometry-card";
      const heading = document.createElement("strong");
      heading.textContent = "Bubble " + (index + 1) + " · " + (region.bubble_id || region.id || index + 1);
      const fields = document.createElement("div");
      fields.className = "bubble-geometry-fields";
      [["X","x"],["Y","y"],["Width","width"],["Height","height"]].forEach(([label,key]) => {
        const wrap = document.createElement("label");
        wrap.textContent = label;
        const field = document.createElement("input");
        field.type = "number";
        field.min = "0";
        field.step = "1";
        field.value = Number(region[key] ?? 0);
        field.addEventListener("change", () => {
          region[key] = Math.max(0, Math.round(Number(field.value) || 0));
          $("pipeline-input").value = json(input);
        });
        wrap.append(field);
        fields.append(wrap);
      });
      card.append(heading, fields);
      host.append(card);
    });
  }
  function applyTypesetSettings() {
    if (current !== "layout") return;
    try {
      const input = parseEditor("pipeline-input");
      input.font_family = $("typeset-font-family").value;
      input.font_size = Number($("typeset-font-size").value) || 42;
      input.style = $("typeset-style").value;
      input.alignment = $("typeset-alignment").value;
      input.padding_ratio = (Number($("typeset-padding").value) || 7) / 100;
      input.line_spacing = (Number($("typeset-line-spacing").value) || 100) / 100;
      input.outline_width = Number($("typeset-outline-width").value) || 0;
      input.text_color = $("typeset-text-color").value;
      input.outline_color = $("typeset-outline-color").value;
      $("pipeline-input").value = json(input);
      renderBubbleGeometry();
    } catch (error) { message(error.message, true); }
  }
  async function loadSystemFonts() {
    try {
      const result = await request("/api/v1/fonts");
      const select = $("typeset-font-family");
      const currentFont = select.value;
      select.replaceChildren();
      (result.fonts || []).forEach(family => {
        const option = document.createElement("option");
        option.value = family;
        option.textContent = family;
        select.append(option);
      });
      if ([...select.options].some(option => option.value === currentFont)) select.value = currentFont;
      else if ([...select.options].some(option => option.value === "Noto Sans Myanmar")) select.value = "Noto Sans Myanmar";
      loadStudioFonts();
    } catch (error) { message("System Font စာရင်းမရပါ — " + error.message, true); }
  }
  function updatePreviews() {
    let input = {}, output = {};
    try { input = parseEditor("pipeline-input"); } catch {}
    try { output = parseEditor("pipeline-output"); } catch {}
    const source = page()?.image_path || "";
    const originalPath = source;
    const cleanPath = history.remove?.output?.image_path || history.extract?.output?.image_path || source;
    // Manual Review must display the already-rendered Typeset page from Auto Run.
    // The layout stage is only created after the user edits; before that, use Typeset output.
    // Free Layout must use the cleaned source as its canvas. Myanmar text is
    // rendered as editable DOM overlays; using a previously typeset bitmap here
    // would hide edits or duplicate the translated text.
    const outPath = current === "layout"
      ? (input.image_path || history.remove?.output?.image_path || history.extract?.output?.image_path || source)
      : (current === "typeset" ? (history.typeset?.output?.image_path || cleanPath) : (imagePath(output) || cleanPath));
    setPreview("pipeline-input-image", "pipeline-input-empty", originalPath, "မူရင်းစာမျက်နှာ ပုံမရှိသေးပါ");
    setPreview("pipeline-output-image", "pipeline-output-empty", outPath, "Output preview မရှိသေးပါ");
    renderManualEditors();
    if (current === "extract_translate") renderStudioPairs();
    if (current === "layout") { renderBubbleGeometry(); renderDraggableBubbles(); }
  }
  function defaultInput(stage) {
    const source = page()?.image_path || "";
    if (stage === "extract_translate") return { image_path: source };
    if (stage === "extract") return { image_path: source };
    if (stage === "remove") return {
      image_path: history.extract?.output?.image_path || source,
      regions: history.extract?.output?.regions || [],
      model: $("inpainting-model")?.value || "lama_manga",
      removal_mode: $("removal-mode")?.value || "speech_text_only",
      padding_ratio: Number($("mask-padding")?.value || 0.02)
    };
    if (stage === "translate") return {
      regions: (history.extract?.output?.regions || []).map((r, i) => ({ ...r, id: r.id || String(i + 1) }))
    };
    if (stage === "typeset") {
      const paired = stageDrafts.get(draftKey("extract_translate"))?.input?.regions || history.extract_translate?.output?.regions || [];
      if (paired.length) return { image_path:history.remove?.output?.image_path || history.extract?.output?.image_path || source, regions:paired.map(r=>({...r})), font_family:window.__comicSelectedProject?.font_family || "Noto Sans Myanmar", style:window.__comicSelectedProject?.typesetting_style || "original_bubble", font_size:42, alignment:"center", padding_ratio:.07, line_spacing:1, outline_width:2, text_color:"#171717", outline_color:"#ffffff" };
      const regions = history.extract?.output?.regions || [];
      const translations = history.translate?.output?.translations || [];
      const byId = new Map(translations.map(t => [String(t.id ?? t.bubble_id ?? t.region_id ?? ""), String(t.text ?? t.translated_text ?? t.translation ?? t.value ?? "").trim()]));
      const balloons = new Map();
      regions.forEach((r, i) => {
        // OCR line regions are grouped into one translation per detected balloon.
        // Keep that translation once; do not append the same bubble text for every OCR line.
        const regionId = String(r.id || i + 1);
        const key = String(r.bubble_id || ("region-" + regionId));
        if (!balloons.has(key)) {
          const translated = byId.get(key) || byId.get(regionId) || String(translations[balloons.size]?.text ?? translations[balloons.size]?.translated_text ?? translations[balloons.size]?.translation ?? "").trim();
          balloons.set(key, {
            ...r,
            id: key,
            bubble_id: key,
            x: Number(r.bubble_x ?? r.x),
            y: Number(r.bubble_y ?? r.y),
            width: Number(r.bubble_width ?? r.width),
            height: Number(r.bubble_height ?? r.height),
            translated_text: translated
          });
        } else {
          // Older saved translations may be line-level. Add only distinct lines;
          // never repeat a bubble-level translation already assigned above.
          const lineText = byId.get(regionId) || "";
          const balloon = balloons.get(key);
          if (lineText && lineText !== balloon.translated_text &&
              !balloon.translated_text.split("\n").includes(lineText)) {
            balloon.translated_text = [balloon.translated_text, lineText].filter(Boolean).join("\n");
          }
        }
      });
      return {
        image_path: history.remove?.output?.image_path || history.extract?.output?.image_path || source,
        regions: [...balloons.values()],
        font_family: window.__comicSelectedProject?.font_family || "Noto Sans Myanmar",
        style: window.__comicSelectedProject?.typesetting_style || "original_bubble",
        font_size: 42,
        alignment: "center",
        padding_ratio: 0.07,
        line_spacing: 1.0,
        outline_width: 2,
        text_color: "#171717",
        outline_color: "#ffffff"
      };
    }
    if (stage === "layout") {
      // Step 4 starts from the exact translated regions used by Step 3.
      // Preserve Step 3 bubble geometry as the initial free-layout position.
      const typesetDraft = stageDrafts.get(draftKey("typeset"))?.input;
      const savedTypeset = typesetDraft?.regions?.length ? typesetDraft :
        (history.typeset?.input?.regions?.length ? history.typeset.input : defaultInput("typeset"));
      // Reopen saved Auto Run pages even if the Typeset run input was not retained.
      const combinedPairs = stageDrafts.get(draftKey("extract_translate"))?.input?.regions ||
        history.extract_translate?.output?.regions || [];
      const paired = savedTypeset.regions?.length ? savedTypeset.regions : combinedPairs;
      const sourceRegions = paired;
      const regions = sourceRegions.map((region, index) => {
        const x = Number(region.x ?? region.bubble_x ?? 0);
        const y = Number(region.y ?? region.bubble_y ?? 0);
        const width = Number(region.width ?? region.bubble_width ?? 120);
        const height = Number(region.height ?? region.bubble_height ?? 60);
        return { ...region, id:String(region.id || region.bubble_id || index + 1),
          bubble_id:String(region.bubble_id || region.id || index + 1),
          x, y, width, height,
          translated_text:String(region.translated_text || region.translation || "") };
      }).filter(region => region.translated_text.trim());
      return {
        image_path: history.remove?.output?.image_path || history.extract?.output?.image_path || savedTypeset.image_path || source,
        regions,
        font_family: savedTypeset.font_family || window.__comicSelectedProject?.font_family || "Noto Sans Myanmar",
        font_size: savedTypeset.font_size || 42,
        alignment: savedTypeset.alignment || "center",
        text_color: savedTypeset.text_color || "#171717",
        outline_color: savedTypeset.outline_color || "#ffffff",
        outline_width: savedTypeset.outline_width ?? 2,
        line_spacing: savedTypeset.line_spacing || 1
      };
    }
    return {};
  }
  async function exportInput() {
    const outputs = [];
    for (let i = 0; i < pages.length; i++) {
      const result = await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
        "/pipeline?chapter_id=" + encodeURIComponent(pageChapter(i)));
      const layout = (result.stages || []).find(item => item.name === "layout");
      const typeset = (result.stages || []).find(item => item.name === "typeset");
      const path = layout?.output?.image_path || typeset?.output?.image_path;
      // Export only completed translated/rendered pages; never include untouched originals.
      if (path) outputs.push({ index: i + 1, image_path: path });
    }
    return {
      title: importRecord?.output?.title || window.__comicSelectedProject?.name || "Comic Chapter",
      chapter_number: chapter(),
      format: $("export-format")?.value || "cbz",
      ...(selectedExportPath && selectedExportFormat === ($("export-format")?.value || "cbz")
        ? { output_path: selectedExportPath } : {}),
      pages: outputs
    };
  }
  async function prepareStage(stage) {
    if (stage === "export") return await exportInput();
    // Stage 3 and 4 must always be based on the latest upstream result,
    // not an older completed run that may contain empty/stale regions.
    if (stage === "typeset" || stage === "layout") return defaultInput(stage);
    const saved = history[stage];
    // Reuse a successful/reviewed run, but rebuild failed/pending inputs from
    // the latest upstream output so a failed attempt cannot poison retries.
    if (saved && ["completed", "reviewed"].includes(saved.status)) return saved.input || defaultInput(stage);
    return defaultInput(stage);
  }
  function showCurrent() {
    $("manual-studio").dataset.stage = current;
    document.querySelectorAll("[data-studio-stage]").forEach(button => {
      const active = button.dataset.studioStage === current;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    const item = history[current] || {};
    const draft = stageDrafts.get(draftKey(current));
    if (current !== "export") {
      const reusable = item.status && ["completed", "reviewed"].includes(item.status);
      const savedCombined = current === "extract_translate" && item.output?.regions?.length ? { image_path:item.output.image_path || page()?.image_path || "", regions:item.output.regions } : null;
      const savedLayoutUsable = current === "layout" && Array.isArray(item.input?.regions) && item.input.regions.some(r => String(r.translated_text || "").trim());
      const stageInput = (current === "typeset" || current === "layout") ? defaultInput(current) : (reusable ? (item.input || defaultInput(current)) : defaultInput(current));
      $("pipeline-input").value = json(draft?.input || savedCombined || stageInput);
    }
    $("pipeline-output").value = json(draft?.output || item.output || {});
    const model = $("inpainting-model");
    if (model) {
      model.closest("label").hidden = current !== "remove" && current !== "layout";
      $("mask-padding-label").hidden = current !== "remove" && current !== "layout";
      $("removal-mode-label").hidden = current !== "remove" && current !== "layout";
      $("pipeline-reclean").hidden = current !== "layout";
      model.value = (item.input || {}).model || "lama_manga";
      const removalMode = $("removal-mode");
      if (removalMode) removalMode.value = (item.input || {}).removal_mode || "speech_text_only";
      const padding = $("mask-padding");
      if (padding) padding.value = String((item.input || {}).padding_ratio ?? 0.02);
    }
    if (current === "layout") {
      renderStudioPairs();
      const settings = draft?.input || item.input || defaultInput("layout");
      $("typeset-font-family").value = settings.font_family || window.__comicSelectedProject?.font_family || "Noto Sans Myanmar";
      $("typeset-font-size").value = settings.font_size || 42;
      $("typeset-style").value = settings.style || window.__comicSelectedProject?.typesetting_style || "original_bubble";
      $("typeset-alignment").value = settings.alignment || "center";
      $("typeset-padding").value = Math.round((settings.padding_ratio ?? 0.07) * 100);
      $("typeset-line-spacing").value = Math.round((settings.line_spacing ?? 1) * 100);
      $("typeset-outline-width").value = settings.outline_width ?? 2;
      $("typeset-text-color").value = settings.text_color || "#171717";
      $("typeset-outline-color").value = settings.outline_color || "#ffffff";
    }
    renderStages();
    updatePreviews();
    if (current === "layout") {
      renderBubbleGeometry();
      renderDraggableBubbles();
      const image=$("pipeline-output-image");
      if(image && !image.complete) image.addEventListener("load",renderDraggableBubbles,{once:true});
    }
    updatePageNavigation();
  }
  const stageDrafts = new Map();
  function draftKey(stage = current, index = pageIndex) { return pageChapter(index) + "::" + stage; }
  function rememberStageDraft(stage = current) {
    if (!page() || stage === "export") return;
    try {
      stageDrafts.set(draftKey(stage), {
        input: parseEditor("pipeline-input"),
        output: parseEditor("pipeline-output")
      });
    } catch {}
  }
  async function selectStage(stage) {
    if (stage !== current) rememberStageDraft(current);
    current = stage;
    const draft = stageDrafts.get(draftKey(stage));
    if (stage === "export") $("pipeline-input").value = json(await exportInput());
    else $("pipeline-input").value = json(draft?.input || await prepareStage(stage));
    $("pipeline-output").value = json(draft?.output || history[stage]?.output || {});
    showCurrent();
    progress(0, 0, labels[names.indexOf(stage)] + " ကို ရွေးထားသည်။", labels[names.indexOf(stage)], null);
  }
  function updatePageNavigation() {
    const picker = $("page-select");
    if (picker) {
      const pageSignature = pages.map(item => item.filename || item.source_member || "").join("|");
      if (picker.options.length !== pages.length || picker.dataset.pageSignature !== pageSignature) {
        picker.replaceChildren();
        pages.forEach((item, index) => { const option=document.createElement("option"); option.value=String(index); option.textContent=String(index+1).padStart(3,"0")+" · "+(item.filename||item.source_member||("Page "+(index+1))); picker.append(option); });
        picker.dataset.pageSignature = pageSignature;
      }
      picker.disabled = running || !pages.length;
      picker.value = pages.length ? String(pageIndex) : "";
    }
    $("page-counter").textContent = pages.length ? "စာမျက်နှာ " + (pageIndex + 1) + " / " + pages.length : "စာမျက်နှာ မရှိသေးပါ";
    $("page-file-name").textContent = page()?.filename || page()?.source_member || (pages.length ? "Imported comic page" : "EPUB / ZIP / Images ကို Import လုပ်ပါ");
    $("page-previous").disabled = running || pageIndex <= 0;
    $("page-next").disabled = running || pageIndex >= pages.length - 1;
    $("pipeline-auto").disabled = running || !pages.length;
    $("pipeline-run").disabled = running || !page();
    $("pipeline-save").disabled = running || !page();
    $("pipeline-save-page").disabled = running || !page();
    const chapterExportButton = $("pipeline-export-chapter-webp");
    if (chapterExportButton) chapterExportButton.disabled = running || !pages.length;
    $("pipeline-next").disabled = running || !page() || current === "layout";
  }
  let loadedProjectId = "";
  async function reload() {
    if (!projectId()) return;
    const nextProjectId = String(projectId());
    if (loadedProjectId !== nextProjectId) {
      loadedProjectId = nextProjectId;
      // Never reuse the previous project's page list, chapter, or cached stage drafts.
      pageHistories.clear();
      stageDrafts.clear();
      history = {};
      pages = [];
      importRecord = null;
      pageIndex = 0;
    }
    const chapterList = await loadChapters();
    activeChapterId = chapter();
    if (!chapterList.length) {
      pages = []; importRecord = null; history = {};
      updatePageNavigation();
    } else {
      pageIndex = 0;
      await loadImport();
      if (page()) await loadPageHistory();
    }
    current = "extract_translate";
    showCurrent();
    progress(0, 0, pages.length ? "Import ပြီးပါပြီ။ Auto Run သို့မဟုတ် Manual ကိုရွေးပါ။" : "EPUB / ZIP / ပုံဖိုင် Import လုပ်ပါ။", "မစရသေး", null);
  }
  function showExportLink(output) {
    const link = $("export-download");
    if (!output?.file_path) { link.hidden = true; return; }
    const customDestination = Boolean(selectedExportPath && output.file_path === selectedExportPath);
    link.hidden = customDestination;
    if (!customDestination) {
      link.href = api + "/api/v1/projects/" + encodeURIComponent(projectId()) +
        "/export-file?path=" + encodeURIComponent(output.file_path);
      link.textContent = (output.format || "ဖိုင်") + " · " + (output.page_count || pages.length) + " မျက်နှာ Download";
    }
    $("show-export-location").hidden = !customDestination;
    $("show-export-location").dataset.isDirectory = "";
    $("show-export-location").dataset.filePath = customDestination ? output.file_path : "";
  }
  async function runStage(stage = current, options = {}) {
    const input = options.input || parseEditor("pipeline-input");
    if(stage==="extract_translate")return runCombinedStage(input,options);
    const chapterId = stage === "export" ? chapter() : pageChapter(pageIndex);
    const stageLabel = stage === "export" ? "Project Save / Export" : labels[names.indexOf(stage)];
    if (!options.silent) {
      message("လုပ်ဆောင်နေသည် — " + stageLabel + "…");
      progress(options.done || 0, options.total || 1, "လုပ်ဆောင်နေသည် — " + stageLabel + "…", stageLabel, pageIndex + 1);
    }
    $("pipeline-input").value = json(input);
    updatePreviews();
    const result = await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
      "/pipeline/" + stage + "/run?chapter_id=" + encodeURIComponent(chapterId), {
        method: "POST", body: JSON.stringify({ input, persist: Boolean(options.persist) })
      });
    if (stage !== "export") { history[stage] = result.run; stageDrafts.delete(draftKey(stage)); if(stage==="remove"){delete history.typeset;delete history.layout;stageDrafts.delete(draftKey("typeset"));stageDrafts.delete(draftKey("layout"));} if(stage==="typeset"){delete history.layout;stageDrafts.delete(draftKey("layout"));} pageHistories.set(historyKey(pageIndex), { ...history }); }
    $("pipeline-input").value = json(input);
    $("pipeline-output").value = json(result.run.output);
    if (stage === "export") showExportLink(result.run.output);
    updatePreviews();
    renderStages();
    if (!options.silent) message(stageLabel + " ပြီးပါပြီ။");
    return result.run.output;
  }
  async function saveOutput() {
    const output = parseEditor("pipeline-output");
    const editChapter = current === "export" ? chapter() : pageChapter(pageIndex);
    const result = await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
      "/pipeline/" + current + "/output?chapter_id=" + encodeURIComponent(editChapter), {
        method: "PUT", body: JSON.stringify({ output })
      });
    history[current] = result.run;
    renderStages();
    updatePreviews();
    message("ပြင်ဆင်ထားတဲ့ ရလဒ်ကို သိမ်းပြီးပါပြီ။");
  }

  async function persistCurrentStageOutput() {
    if (!page() || current === "export" || !history[current]) return;
    let output;
    try { output = parseEditor("pipeline-output"); } catch { return; }
    const editChapter = pageChapter(pageIndex);
    const result = await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
      "/pipeline/" + current + "/output?chapter_id=" + encodeURIComponent(editChapter), {
        method: "PUT", body: JSON.stringify({ output })
      });
    history[current] = result.run;
    // Keep the stage input draft too (notably manually dragged Typeset positions)
    // while persisting the editable output to the local project history.
    stageDrafts.set(draftKey(current), {
      input: parseEditor("pipeline-input"),
      output
    });
    renderStages();
  }
  function addAutoLog(level, text) {
    const panel = $("auto-run-log");
    if (!panel) return;
    if (panel.textContent === "Auto Run မစရသေးပါ။") panel.textContent = "";
    const stamp = new Date().toLocaleTimeString();
    panel.textContent += "[" + stamp + "] [" + level + "] " + text + "\n";
    const lines = panel.textContent.split("\n");
    if (lines.length > 501) panel.textContent = lines.slice(-501).join("\n");
    panel.scrollTop = panel.scrollHeight;
  }
  async function waitIfPaused() {
    while (paused && !stopRequested) await new Promise(resolve => setTimeout(resolve, 200));
    if (stopRequested) throw new Error("ရပ်တန့်ရန် တောင်းဆိုထားသည်။");
  }
  async function autoRun() {
    if (running || !pages.length || !chapter()) return;
    running = true; paused = false; stopRequested = false;
    renderedPages = [];
    $("auto-run-log").textContent = "";
    addAutoLog("INFO", "Chapter Auto Batch စတင်သည်။ စာမျက်နှာ " + pages.length + " ခု။");
    $("pipeline-auto").disabled = true;
    $("pipeline-pause").disabled = false;
    $("pipeline-stop").disabled = false;
    updatePageNavigation();
    const total = pages.length * 3 + 2;
    let done = 0;
    let failedPages = 0;

    try {
      await waitIfPaused();
      progress(0, total, "AI က စာအုပ်ရဲ့ genre၊ tone၊ ဇာတ်ကောင်နဲ့ ရေးဟန်ကို အရင်လေ့လာနေသည်…", "Book Profile", 0);
      addAutoLog("AI", "မူလ Book Analysis workflow ကို အရင်လုပ်နေသည်။");
      const profileResult = await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
        "/analyze-book?chapter_id=" + encodeURIComponent(chapter()), { method: "POST" });
      addAutoLog("OK", "Book Profile ပြီးပါပြီ။ " + (profileResult.model || "AI") + " · " +
        (profileResult.already_analyzed ? "ရှိပြီးသား profile ကို ပြန်သုံးသည်။" : "အသစ်ဖန်တီးပြီးပါပြီ။"));

      await waitIfPaused();
      progress(done, total, "Chapter ရှိ ပုံအားလုံးကို Local OCR လုပ်နေသည်။ Gemini မခေါ်သေးပါ။", "OCR · All Pages", 0);
      addAutoLog("OCR", "စာမျက်နှာ " + pages.length + " ခုလုံးကို အရင် OCR လုပ်မည်။ ဒီအဆင့်မှာ Gemini API မခေါ်ပါ။");
      pageHistories.clear();
      const batchResult = await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
        "/chapters/" + encodeURIComponent(chapter()) + "/auto-batch", { method: "POST" });
      done += pages.length;
      addAutoLog("OK", "OCR ပြီးပါပြီ — " + batchResult.ocr_region_count + " regions။");
      (batchResult.ocr_failed_pages || []).forEach(item =>
        addAutoLog("WARN", "စာမျက်နှာ " + item.page + " OCR မအောင်မြင်ပါ။ " + item.error));
      progress(done, total, "Chapter တစ်ခန်းလုံးအတွက် Glossary တစ်ကြိမ်တည်း ဖန်တီးနေသည်…", "Glossary · 1 Request", 0);
      done++;
      addAutoLog("GLOSSARY", "Chapter တစ်ခန်းလုံး OCR စာသားကို စုပြီး API တစ်ကြိမ်ခေါ်ပြီးပါပြီ။ " +
        (batchResult.glossary_model || "") + " · " + batchResult.glossary_count + " entries။");
      progress(done, total, "Chapter တစ်ခန်းလုံးကို Translation တစ်ကြိမ်တည်း လုပ်နေသည်…", "Translation · 1 Request", 0);
      done++;
      addAutoLog("TRANSLATE", "Glossary ပြီးနောက် Chapter တစ်ခန်းလုံးကို API တစ်ကြိမ်ခေါ်ပြီးပါပြီ။ " +
        (batchResult.translation_model || "") + " · " + batchResult.translated_bubble_count + " bubbles။");

      for (let p = 0; p < pages.length; p++) {
        await waitIfPaused();
        if (stopRequested) throw new Error("ရပ်တန့်ရန် တောင်းဆိုထားသည်။");
        pageIndex = p;
        current = "extract_translate";
        try {
          await loadPageHistory();
          if (!history.extract?.output?.regions?.length) {
            throw new Error("OCR History မတွေ့ပါ။");
          }
        } catch (error) {
          failedPages++;
          done += 2;
          addAutoLog("ERROR", "စာမျက်နှာ " + (p + 1) + " — OCR/Translation History ဖတ်မရပါ။ " + error.message);
          continue;
        }

        const pageSteps = ["remove", "typeset"];
        let pageFailed = false;
        for (const stage of pageSteps) {
          await waitIfPaused();
          if (stopRequested) throw new Error("ရပ်တန့်ရန် တောင်းဆိုထားသည်။");
          current = stage;
          const stageLabel = labels[names.indexOf(stage)];
          showCurrent();
          progress(done, total, "စာမျက်နှာ " + (p + 1) + "/" + pages.length + " — " + stageLabel + " လုပ်နေသည်…", stageLabel, p + 1);
          try {
            const output = await runStage(stage, {
              input: defaultInput(stage), silent: true, done, total, persist: true
            });
            done++;
            addAutoLog("OK", "စာမျက်နှာ " + (p + 1) + " — " + stageLabel + " ပြီးပါပြီ။");
            progress(done, total, "စာမျက်နှာ " + (p + 1) + "/" + pages.length + " — " + stageLabel + " ပြီးပါပြီ။", stageLabel, p + 1);
            if (stage === "typeset" && output.image_path) {
              renderedPages.push({ index: p + 1, image_path: output.image_path });
            }
          } catch (error) {
            if (stopRequested) throw error;
            failedPages++;
            done += stage === "remove" ? 2 : 1;
            addAutoLog("ERROR", "စာမျက်နှာ " + (p + 1) + " — " + stageLabel + " မအောင်မြင်ပါ။ " + error.message);
            addAutoLog("SKIP", "ဒီစာမျက်နှာရဲ့ ကျန်အဆင့်ကို ကျော်ပြီး နောက်စာမျက်နှာသို့ ဆက်မည်။");
            break;
          }
        }
      }
      await waitIfPaused();
      progress(total, total, "Chapter Auto Batch ပြီးဆုံးပါပြီ။ Project Save ကို ကိုယ်တိုင်လုပ်နိုင်ပါပြီ။", "ပြီးဆုံး", pages.length);
      const summary = "ပြီးဆုံးပါပြီ — အောင်မြင်သော " + renderedPages.length +
        " မျက်နှာ၊ Error/Skip " + failedPages + " မျက်နှာ။ Glossary ၁ ကြိမ်၊ Translation ၁ ကြိမ်။";
      addAutoLog("INFO", summary);
      message(summary, failedPages > 0);

    } catch (error) {
      addAutoLog("ERROR", stopRequested ? "အသုံးပြုသူက ရပ်တန့်ခဲ့သည်။ " + error.message :
        "Chapter Auto Batch အမှား: " + error.message);
      message(stopRequested ? "လုပ်ငန်းစဉ်ကို ရပ်ထားပါတယ်။ သိမ်းပြီးသား OCR/Translation ရလဒ်တွေကို ထိန်းထားပါတယ်။" :
        "Auto Batch မအောင်မြင်ပါ။ Log ကိုစစ်ပါ။ " + error.message, true);
    } finally {
      running = false; paused = false; stopRequested = false;
      $("pipeline-pause").disabled = true;
      $("pipeline-stop").disabled = true;
      $("pipeline-pause").textContent = "Pause";
      const lastRendered = renderedPages.length ? renderedPages[renderedPages.length - 1].index - 1 : -1;
      if (lastRendered >= 0) pageIndex = lastRendered;
      pageHistories.clear();
      await loadPageHistory().catch(() => {});
      current = "layout";
      showCurrent();
      updatePageNavigation();
    }
  }
  async function importFiles(input, kind) {
    const files = [...(input.files || [])];
    if (!files.length || !projectId()) return;
    input.disabled = true;
    message("ဖိုင်တွေကို Import လုပ်နေပါတယ်…");
    progress(0, 1, "ဖိုင်တွေကို Import လုပ်နေပါတယ်…", "Import", 0);
    try {
      if (!chapter()) {
        const fallbackTitle = (files[0].name || "Chapter 1").replace(/\.[^.]+$/, "") || "Chapter 1";
        await createChapter(fallbackTitle);
      }
      const body = new FormData();
      const endpoint = kind === "images" ? "import-images" : "import-" + kind;
      if (kind === "images") files.forEach(file => body.append("files", file));
      else body.append("file", files[0]);
      const response = await fetch(api + "/api/v1/projects/" + encodeURIComponent(projectId()) +
        "/" + endpoint + "?chapter_id=" + encodeURIComponent(chapter()), { method: "POST", body });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.detail || "Import မအောင်မြင်ပါ။");
      importRecord = result.run;
      await loadChapters(chapter());
      const sourceType = result.import?.source_type;
      if (sourceType === "epub" || sourceType === "cbz" || sourceType === "zip") {
        $("export-format").value = sourceType;
      }
      pages = result.import.pages || [];
      pageHistories.clear(); stageDrafts.clear();
      pageIndex = 0;
      history = {};
      current = "extract_translate";
      progress(0, 1, "စာအုပ်ကို AI က အရင်ဖတ်ပြီး genre၊ tone နဲ့ character voice ကို သတ်မှတ်နေသည်…", "Book Profile", 0);
      addAutoLog("AI", "Import ပြီးပါပြီ။ စာအုပ်ရဲ့ nature နဲ့ ရေးဟန်ကို အရင်လေ့လာနေသည်။");
      try {
        const profile = await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
          "/analyze-book?chapter_id=" + encodeURIComponent(chapter()), { method: "POST" });
        addAutoLog("OK", "Book Profile သိမ်းပြီးပါပြီ။ " +
          (profile.already_analyzed ? "ရှိပြီးသား profile ကို ပြန်သုံးသည်။" : "AI analysis ပြီးပါပြီ။"));
      } catch (profileError) {
        addAutoLog("WARN", "Book Profile မပြီးသေးပါ။ Auto Run စချိန်တွင် ထပ်ကြိုးစားမည်။ " + profileError.message);
      }
      await loadPageHistory();
      showCurrent();
      progress(1, 1, "Import ပြီးပါပြီ။ အလိုအလျောက် မစပါ။ Auto Run သို့မဟုတ် Manual ကိုရွေးပါ။", "Import ပြီး", 1);
      message("Import အောင်မြင်ပါတယ်။ စာမျက်နှာ " + pages.length + " ခု ရပါပြီ။ အခုမှ စတင်ရန် ရွေးချယ်နိုင်ပါတယ်။");
    } catch (error) {
      message("Import မအောင်မြင်ပါ — " + error.message, true);
    } finally {
      input.disabled = false;
      input.value = "";
      updatePageNavigation();
    }
  }
  async function changePage(delta) {
    if (running || !pages.length) return;
    rememberStageDraft(current);
    pageHistories.set(historyKey(pageIndex), { ...history });
    pageIndex = Math.max(0, Math.min(pages.length - 1, pageIndex + delta));
    await loadPageHistory();
    showCurrent();
    message("စာမျက်နှာ " + (pageIndex + 1) + " ကို ပြထားပါတယ်။");
  }

  $("pipeline-chapter").addEventListener("change", async () => {
    if (running || !chapter()) return;
    // Keep unsaved drafts in memory, scoped by chapter/page; never write to DB here.
    rememberStageDraft(current);
    pageHistories.set(historyKey(pageIndex), { ...history });
    activeChapterId = chapter();
    pageIndex = 0; history = {}; pages = []; importRecord = null;
    await loadImport();
    if (page()) await loadPageHistory();
    showCurrent(); updatePageNavigation();
    message("ရွေးထားသော Chapter ကို ဖွင့်ပြီးပါပြီ။ မသိမ်းရသေးသော ပြင်ဆင်ချက်များကို မှတ်ထားသည်။");
  });

  $("epub-import-file").addEventListener("change", event => importFiles(event.target, "epub"));
  $("zip-import-file").addEventListener("change", event => importFiles(event.target, "zip"));
  $("images-import-file").addEventListener("change", event => importFiles(event.target, "images"));
  $("export-format").addEventListener("change", () => {
    if (selectedExportFormat && selectedExportFormat !== $("export-format").value) {
      selectedExportPath = ""; selectedExportFormat = "";
      $("export-destination-label").textContent = "Default: Project folder";
      $("show-export-location").hidden = true;
    }
    
  });
  $("choose-export-destination").addEventListener("click", async () => {
    const format = $("export-format").value || "cbz";
    let safeTitle = String(window.__comicSelectedProject?.name || "comic");
    for (const ch of ["/", "\\", ":", "*", "?", "\"", "<", ">", "|"]) safeTitle = safeTitle.split(ch).join("_");
    const safeChapter = String(chapter()).split("").map(ch => /[0-9A-Za-z_-]/.test(ch) ? ch : "_").join("");
    const extension = format === "webp" ? "zip" : (["epub", "pdf", "zip"].includes(format) ? format : "cbz");
    try {
      if (window.comicTranslator.isWeb) {
        // Browser downloads are handled by the export link; the file is created
        // in the project's server-side exports folder.
        selectedExportPath = ""; selectedExportFormat = "";
        $("export-destination-label").textContent = "Project folder · Download to iPhone";
        $("show-export-location").hidden = true;
        message("Export ကို PC Project folder ထဲသိမ်းပြီး iPhone မှာ Download လုပ်နိုင်ပါမယ်။");
        return;
      }
      const chosen = await window.comicTranslator.chooseExportPath({ format, defaultName: safeTitle + "-chapter-" + safeChapter + "." + extension });
      if (!chosen) return;
      selectedExportPath = chosen; selectedExportFormat = format;
      $("export-destination-label").textContent = chosen;
      $("show-export-location").hidden = true;
      message("Export သိမ်းမည့်နေရာ သတ်မှတ်ပြီးပါပြီ။");
    } catch (error) { message("Export destination မရွေးနိုင်ပါ — " + error.message, true); }
  });
  $("show-export-location").addEventListener("click", () => {
    const button = $("show-export-location");
    const filePath = button.dataset.filePath;
    if (!filePath) return;
    if (button.dataset.isDirectory === "true" && window.comicTranslator.openExportDirectory) {
      window.comicTranslator.openExportDirectory(filePath);
    } else {
      window.comicTranslator.showExportInFolder(filePath);
    }
  });
  $("images-import-file").addEventListener("change", event => importFiles(event.target, "images"));
  $("page-previous").addEventListener("click", () => changePage(-1).catch(error => message(error.message, true)));
  $("page-next").addEventListener("click", () => changePage(1).catch(error => message(error.message, true)));
  $("page-select")?.addEventListener("change", async event => {
    const next = Number(event.target.value);
    if (!Number.isInteger(next) || next < 0 || next >= pages.length || running) return;
    rememberStageDraft(current);
    pageHistories.set(historyKey(pageIndex), { ...history });
    pageIndex = next;
    await loadPageHistory();
    current = "layout";
    showCurrent();
    message("ရွေးထားသော စာမျက်နှာကို Manual Review အတွက် ဖွင့်ပြီးပါပြီ။");
  });
  $("pipeline-run-visible").addEventListener("click", () => $("pipeline-run").click());
  $("pipeline-reclean").addEventListener("click", async () => {
    try {
      const cleanInput = defaultInput("remove");
      cleanInput.model = $("inpainting-model").value;
      cleanInput.removal_mode = $("removal-mode").value;
      cleanInput.padding_ratio = Number($("mask-padding").value);
      const cleaned = await runStage("remove", { input: cleanInput });
      const layoutInput = parseEditor("pipeline-input");
      layoutInput.image_path = cleaned.image_path || cleanInput.image_path;
      $("pipeline-input").value = json(layoutInput);
      await runStage("layout", { input: layoutInput });
      message("Clean ကို Setting အသစ်နဲ့ ပြန်လုပ်ပြီး Manual Layout ကို ပြန်ရေးဆွဲပြီးပါပြီ။");
    } catch (error) { message("Clean ပြန်လုပ်မရပါ — " + error.message, true); }
  });
  $("pipeline-save-visible").addEventListener("click", () => $("pipeline-save").click());
  $("pipeline-run").addEventListener("click", async () => {
    try {
      if (current === "extract_translate") {
        await runStage("extract_translate", { input: parseEditor("pipeline-input") });
        await runStage("remove", { input: defaultInput("remove") });
        await runStage("typeset", { input: defaultInput("typeset") });
        await loadPageHistory();
        current = "layout";
        $("pipeline-input").value = json(defaultInput("layout"));
        $("pipeline-output").value = json(history.layout?.output || {});
        showCurrent();
        message("ဒီစာမျက်နှာ Auto Processing ပြီးပါပြီ။ အဆင့် ၄ မှာ Manual ပြင်နိုင်ပါပြီ။");
      } else {
        await runStage("layout", { input: parseEditor("pipeline-input") });
      }
    } catch (error) { message("လုပ်ဆောင်မှု မအောင်မြင်ပါ — " + error.message, true); }
  });
  $("pipeline-save").addEventListener("click", () => saveProject().catch(error => message(error.message, true)));

  async function drawManualPreviewText(context, bitmap, layoutInput) {
    const overlay = $("typeset-drag-overlay");
    if (!overlay || !Array.isArray(layoutInput?.regions)) return;
    const overlayRect = overlay.getBoundingClientRect();
    const displayScale = overlay.clientWidth / Math.max(1, bitmap.width);
    if (!Number.isFinite(displayScale) || displayScale <= 0) return;
    if (document.fonts?.ready) await document.fonts.ready;

    const boxes = [...overlay.querySelectorAll(".free-layout-box")];
    for (const box of boxes) {
      const id = String(box.dataset.regionId || "");
      const region = layoutInput.regions.find(item => String(item.bubble_id || item.id || "") === id);
      const text = String(region?.translated_text || "").trim();
      const textNode = box.firstChild;
      if (!region || !text.trim() || !textNode || textNode.nodeType !== Node.TEXT_NODE) continue;

      // Ask Chromium itself where each character landed in the live preview.
      // This preserves the preview's actual word wrapping and vertical alignment.
      const boxRect = box.getBoundingClientRect();
      const range = document.createRange();
      const lines = [];
      let utf16Offset = 0;
      for (const character of Array.from(text)) {
        const length = character.length;
        range.setStart(textNode, utf16Offset);
        range.setEnd(textNode, utf16Offset + length);
        const rect = range.getBoundingClientRect();
        utf16Offset += length;
        if (!rect || (!rect.width && !rect.height)) continue;
        const top = rect.top;
        let line = lines.find(item => Math.abs(item.top - top) <= 1.25);
        if (!line) {
          line = { top, bottom: rect.bottom, left: rect.left, right: rect.right, text: "" };
          lines.push(line);
        }
        line.text += character;
        line.left = Math.min(line.left, rect.left);
        line.right = Math.max(line.right, rect.right);
        line.bottom = Math.max(line.bottom, rect.bottom);
      }
      range.detach?.();
      if (!lines.length) continue;
      lines.sort((a, b) => a.top - b.top);

      const css = getComputedStyle(box);
      const toBitmap = value => value / displayScale;
      const fontSize = toBitmap(Number.parseFloat(css.fontSize) || 0);
      const lineHeight = css.lineHeight === "normal" ? fontSize * 1.2 : toBitmap(Number.parseFloat(css.lineHeight) || 0);
      const boxX = toBitmap(boxRect.left - overlayRect.left);
      const boxY = toBitmap(boxRect.top - overlayRect.top);
      context.save();
      context.beginPath();
      context.rect(
        toBitmap(boxRect.left - overlayRect.left),
        toBitmap(boxRect.top - overlayRect.top),
        toBitmap(boxRect.width),
        toBitmap(boxRect.height)
      );
      context.clip();
      context.font = [css.fontStyle, css.fontVariant, css.fontWeight, fontSize + "px", css.fontFamily].filter(Boolean).join(" ");
      context.fillStyle = css.color;
      context.textAlign = "left";
      context.textBaseline = "alphabetic";
      context.direction = css.direction || "ltr";
      if ("letterSpacing" in context) context.letterSpacing = toBitmap(Number.parseFloat(css.letterSpacing) || 0) + "px";
      if ("fontKerning" in context && css.fontKerning) context.fontKerning = css.fontKerning;

      // Match renderDraggableBubbles(): it applies four 1 CSS-pixel
      // text-shadow offsets using region/input outline_color. Do not parse
      // computed CSS text-shadow because Chromium serializes color before offsets.
      const outlineColor = region.outline_color || layoutInput.outline_color || "#ffffff";
      const outlineOffset = toBitmap(1);
      const outlinePasses = [
        [-outlineOffset, 0], [outlineOffset, 0],
        [0, -outlineOffset], [0, outlineOffset]
      ];

      for (const line of lines) {
        const left = toBitmap(line.left - overlayRect.left);
        const centerY = toBitmap((line.top + line.bottom) / 2 - overlayRect.top);
        const metrics = context.measureText(line.text);
        const ascent = Number(metrics.actualBoundingBoxAscent || metrics.fontBoundingBoxAscent || fontSize * 0.8);
        const descent = Number(metrics.actualBoundingBoxDescent || metrics.fontBoundingBoxDescent || fontSize * 0.2);
        const baseline = centerY + (ascent - descent) / 2;
        const availableWidth = Math.max(1, toBitmap(line.right - line.left));

        // Draw the same four crisp outline offsets used by the live preview.
        context.save();
        context.fillStyle = outlineColor;
        context.shadowColor = "transparent";
        context.shadowBlur = 0;
        context.shadowOffsetX = 0;
        context.shadowOffsetY = 0;
        for (const [offsetX, offsetY] of outlinePasses) {
          context.fillText(line.text, left + offsetX, baseline + offsetY, availableWidth);
        }
        context.restore();
        context.fillStyle = css.color;
        context.shadowColor = "transparent";
        context.shadowBlur = 0;
        context.shadowOffsetX = 0;
        context.shadowOffsetY = 0;
        context.fillText(line.text, left, baseline, availableWidth);
      }
      context.restore();
    }
  }

  async function waitForPreviewImage(image) {
    if (typeof image.decode === "function") {
      try { await image.decode(); } catch {}
    }
    if (image.complete && image.naturalWidth > 0) return;
    await new Promise((resolve, reject) => {
      image.addEventListener("load", resolve, { once: true });
      image.addEventListener("error", () => reject(new Error("Preview ပုံကို မဖွင့်နိုင်ပါ။")), { once: true });
    });
    if (!image.naturalWidth) throw new Error("Preview ပုံအရွယ်အစား မမှန်ပါ။");
  }

  async function exportChapterWebp() {
    const button = $("pipeline-export-chapter-webp");
    if (!pages.length || running) return;
    if (!window.comicTranslator?.chooseWebpDirectory || !window.comicTranslator?.writeWebpInDirectory) {
      throw new Error("Chapter WEBP folder export ကို Desktop App မှာသာ အသုံးပြုနိုင်ပါတယ်။");
    }
    rememberStageDraft(current);
    pageHistories.set(historyKey(pageIndex), { ...history });
    const originalIndex = pageIndex;
    const originalCurrent = current;
    const originalHistory = history;
    const directory = await window.comicTranslator.chooseWebpDirectory();
    if (!directory) return;
    button.disabled = true;
    let completed = 0;
    const usedNames = new Set();
    try {
      for (let i = 0; i < pages.length; i++) {
        pageIndex = i;
        await loadPageHistory();
        current = "layout";
        const savedDraft = stageDrafts.get(draftKey("layout", i));
        const layoutInput = savedDraft?.input?.regions?.length
          ? savedDraft.input
          : (history.layout?.input?.regions?.length ? history.layout.input : defaultInput("layout"));
        const hasManualText = Array.isArray(layoutInput?.regions) && layoutInput.regions.some(region => String(region.translated_text || "").trim());
        const cleanPath = layoutInput?.image_path || history.remove?.output?.image_path ||
          history.extract?.output?.image_path || page()?.image_path || "";
        const sourcePath = hasManualText
          ? cleanPath
          : (history.typeset?.output?.image_path || cleanPath);
        if (!sourcePath) throw new Error("စာမျက်နှာ " + (i + 1) + " ရဲ့ မူရင်းပုံဖိုင် မတွေ့ပါ။");

        if (hasManualText) {
          $("pipeline-output").value = json(history.layout?.output || {});
          showCurrent();
          // showCurrent selects this page stage draft; restore the persisted manual layout input.
          $("pipeline-input").value = json(layoutInput);
          // Rebuild the real editable DOM for this page, then measure the exact
          // Chromium line wrapping and character positions used by single-page WEBP.
          await setPreview("pipeline-output-image", "pipeline-output-empty", sourcePath, "Output preview မရှိသေးပါ");
          await waitForPreviewImage($("pipeline-output-image"));
          if (document.fonts?.ready) await document.fonts.ready;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          renderDraggableBubbles();
          await new Promise(resolve => requestAnimationFrame(resolve));
          const persistOutput = history.layout?.output || { image_path: sourcePath, regions: layoutInput.regions };
          await request("/api/v1/projects/" + encodeURIComponent(projectId()) +
            "/pipeline/layout/output?chapter_id=" + encodeURIComponent(pageChapter(i)), {
              method: "PUT",
              body: JSON.stringify({ input: layoutInput, output: persistOutput })
            });
          stageDrafts.set(draftKey("layout", i), { input: layoutInput, output: persistOutput });
        }

        const response = await fetch(api + "/api/v1/projects/" + encodeURIComponent(projectId()) +
          "/page-file?path=" + encodeURIComponent(sourcePath), { cache: "no-store" });
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(body.detail || ("စာမျက်နှာ " + (i + 1) + " ကို ဖတ်မရပါ။"));
        }
        const bitmap = await createImageBitmap(await response.blob());
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext("2d");
        if (!context) { bitmap.close(); throw new Error("Canvas ကို ဖန်တီးမရပါ။"); }
        context.drawImage(bitmap, 0, 0);
        if (hasManualText) await drawManualPreviewText(context, bitmap, layoutInput);
        bitmap.close();
        const webpBlob = await new Promise(resolve => canvas.toBlob(resolve, "image/webp", 0.90));
        if (!webpBlob) throw new Error("စာမျက်နှာ " + (i + 1) + " ကို WEBP ပြောင်းမရပါ။");

        const originalName = String(page()?.filename || page()?.source_member || ("page-" + String(i + 1).padStart(3, "0")));
        let fileName = originalName.split(/[\\/]/).pop().replace(/\.[^.]+$/, "") || ("page-" + (i + 1));
        fileName = fileName.replace(/[<>:"/\\|?*]/g, "_") + ".webp";
        if (usedNames.has(fileName.toLowerCase())) {
          const dot = fileName.lastIndexOf(".");
          const stem = fileName.slice(0, dot);
          let suffix = 2;
          while (usedNames.has((stem + "-" + suffix + ".webp").toLowerCase())) suffix++;
          fileName = stem + "-" + suffix + ".webp";
        }
        usedNames.add(fileName.toLowerCase());
        const bytes = await webpBlob.arrayBuffer();
        const saved = await window.comicTranslator.writeWebpInDirectory(directory, fileName, bytes);
        if (!saved?.filePath || Number(saved.size) !== bytes.byteLength) {
          throw new Error("စာမျက်နှာ " + (i + 1) + " WEBP ဖိုင် သိမ်းပြီးကြောင်း အတည်မပြုနိုင်ပါ။");
        }
        completed++;
        progress(completed, pages.length, "Chapter WEBP Export လုပ်နေသည် — " + completed + " / " + pages.length, "WEBP Export", i + 1);
      }
      message("Chapter WEBP Export ပြီးပါပြီ — " + completed + " ပုံကို " + directory + " ထဲ သိမ်းပြီးပါပြီ။");
      if (window.comicTranslator.openExportDirectory) {
        $("show-export-location").dataset.filePath = directory;
        $("show-export-location").dataset.isDirectory = "true";
        $("show-export-location").hidden = false;
      }
    } finally {
      pageIndex = originalIndex;
      current = originalCurrent;
      history = pageHistories.get(historyKey(originalIndex)) || originalHistory;
      showCurrent();
      updatePageNavigation();
      button.disabled = running || !pages.length;
    }
  }

  $("pipeline-export-chapter-webp").addEventListener("click", () => {
    exportChapterWebp().catch(error => message("Chapter WEBP Export မအောင်မြင်ပါ — " + error.message, true));
  });

  $("pipeline-save-page").addEventListener("click", async () => {
    const button = $("pipeline-save-page");
    try {
      button.disabled = true;
      const baseName = (page()?.filename || ("page-" + (pageIndex + 1))).replace(/\.[^.]+$/, "");
      // Ask for the native destination before rendering so the Save As dialog appears immediately.
      const desktopSavePath = window.comicTranslator?.chooseWebpPath
        ? await window.comicTranslator.chooseWebpPath(baseName + ".webp")
        : null;
      if (window.comicTranslator?.chooseWebpPath && !desktopSavePath) return;
      // Render only when there is editable translated/layout data. Otherwise export the untouched original.
      let path = history.layout?.output?.image_path || history.typeset?.output?.image_path || "";
      const layoutDraft = current === "layout" ? parseEditor("pipeline-input") : stageDrafts.get(draftKey("layout"))?.input;
      const pairDraft = current === "extract_translate" ? parseEditor("pipeline-input") : stageDrafts.get(draftKey("extract_translate"))?.input;
      const exportManualPreview = current === "layout" &&
        Array.isArray(layoutDraft?.regions) && layoutDraft.regions.length > 0;
      if (exportManualPreview) {
        // Use the clean background plus the browser-rendered text layer from Manual Edit.
        path = layoutDraft.image_path || history.remove?.output?.image_path ||
          history.extract?.output?.image_path || page()?.image_path || "";
      } else if (Array.isArray(pairDraft?.regions) && pairDraft.regions.length &&
                 (current === "extract_translate" || !path)) {
        const typesetInput = {
          ...(history.typeset?.input || defaultInput("typeset")),
          image_path: history.remove?.output?.image_path || history.extract?.output?.image_path ||
            pairDraft.image_path || page()?.image_path || "",
          regions: pairDraft.regions.map(r => ({ ...r }))
        };
        const rendered = await runStage("typeset", { input: typesetInput });
        path = rendered.image_path || path;
      }
      // No render result means no edits/typeset yet: use the imported source image.
      path = path || page()?.image_path || "";
      if (!path) throw new Error("မူရင်းပုံဖိုင် မတွေ့ပါ။");
      const url = api + "/api/v1/projects/" + encodeURIComponent(projectId()) +
        "/page-file?path=" + encodeURIComponent(path);
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.detail || "ပုံဖိုင် ဖတ်မရပါ။");
      }
      const sourceBlob = await response.blob();
      const bitmap = await createImageBitmap(sourceBlob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      if (exportManualPreview) await drawManualPreviewText(context, bitmap, layoutDraft);
      bitmap.close();
      const webpBlob = await new Promise(resolve => canvas.toBlob(resolve, "image/webp", 0.90));
      if (!webpBlob) throw new Error("ဒီ Browser မှာ WEBP ပြောင်းလို့မရပါ။");
      if (desktopSavePath) {
        if (!window.comicTranslator?.writeWebpFile) {
          throw new Error("Desktop file-save bridge မတွေ့ပါ။ App ကို ပိတ်ပြီး ပြန်ဖွင့်ပါ။");
        }
        const fileBytes = await webpBlob.arrayBuffer();
        const saved = await window.comicTranslator.writeWebpFile(desktopSavePath, fileBytes);
        if (!saved?.filePath || Number(saved.size) !== fileBytes.byteLength) {
          throw new Error("WEBP ဖိုင်ရေးပြီးကြောင်း အတည်မပြုနိုင်ပါ။");
        }
        message("WEBP ဖိုင် သိမ်းပြီးပါပြီ — " + saved.filePath);
      } else {
        const objectUrl = URL.createObjectURL(webpBlob);
        const link = document.createElement("a");
        link.href = objectUrl; link.download = baseName + ".webp"; link.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
        message("WEBP Download စတင်လိုက်ပါပြီ။");
      }
    } catch (error) { message("WEBP Export မအောင်မြင်ပါ — " + error.message, true); }
    finally { updatePageNavigation(); }
  });
  $("pipeline-next").addEventListener("click", () => {
    const index = names.indexOf(current);
    if (index < names.length - 1) selectStage(names[index + 1]).catch(error => message(error.message, true));
  });
  $("pipeline-auto").addEventListener("click", autoRun);
  $("clear-auto-log").addEventListener("click", () => { $("auto-run-log").textContent = "Log ရှင်းပြီးပါပြီ။"; });
  $("pipeline-pause").addEventListener("click", () => {
    if (!running) return;
    paused = !paused;
    $("pipeline-pause").textContent = paused ? "ဆက်လုပ်ရန်" : "ခဏရပ်";
    message(paused ? "လက်ရှိအဆင့်ပြီးတာနဲ့ ခဏရပ်စောင့်ပါမယ်။" : "လုပ်ငန်းစဉ် ပြန်စနေပါတယ်။");
  });
  $("pipeline-stop").addEventListener("click", () => {
    if (!running) return;
    stopRequested = true;
    paused = false;
    message("လက်ရှိလုပ်ဆောင်နေတဲ့ အဆင့်ပြီးတာနဲ့ ရပ်ပါမယ်။");
  });
  document.querySelectorAll("[data-zoom]").forEach(button => button.addEventListener("click", () => {
    const target = button.dataset.target;
    const currentZoom = zoomLevels[target] || 1;
    if (button.dataset.zoom === "in") setZoom(target, currentZoom + 0.25);
    else if (button.dataset.zoom === "out") setZoom(target, currentZoom - 0.25);
    else setZoom(target, 1);
  }));
  ["input", "output"].forEach(target => {
    const viewport = $(target + "-zoom-viewport");
    viewport.addEventListener("wheel", event => {
      if (!event.ctrlKey && !event.shiftKey) return;
      event.preventDefault();
      setZoom(target, zoomLevels[target] + (event.deltaY < 0 ? 0.1 : -0.1));
    }, { passive: false });
  });
  // Re-align the editable overlay after window snapping, resizing, or scrolling.
  const outputViewport = $("output-zoom-viewport");
  outputViewport.addEventListener("scroll", () => {
    if (current === "layout") renderDraggableBubbles();
  }, { passive: true });
  window.addEventListener("resize", () => {
    if (current === "layout") renderDraggableBubbles();
  });
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (current === "layout") renderDraggableBubbles();
    }).observe($("pipeline-output-image"));
  }
  $("removal-mode").addEventListener("change", () => {
    if (current !== "remove") return;
    try {
      const input = parseEditor("pipeline-input");
      input.removal_mode = $("removal-mode").value;
      $("pipeline-input").value = json(input);
    } catch (error) { message(error.message, true); }
  });
  $("mask-padding").addEventListener("change", () => {
    if (current !== "remove") return;
    try {
      const input = parseEditor("pipeline-input");
      input.padding_ratio = Number($("mask-padding").value);
      $("pipeline-input").value = json(input);
    } catch (error) { message(error.message, true); }
  });
  ["typeset-font-family","typeset-font-size","typeset-style","typeset-alignment","typeset-padding","typeset-line-spacing","typeset-outline-width","typeset-text-color","typeset-outline-color"].forEach(id => {
    $(id).addEventListener("input", applyTypesetSettings);
    $(id).addEventListener("change", applyTypesetSettings);
  });
  // Refresh the pixel preview after a setting is committed, using the same
  // Qt rendering path as the exported PNG (not browser-side text rendering).
  ["typeset-font-family","typeset-font-size","typeset-style","typeset-alignment","typeset-padding","typeset-line-spacing","typeset-outline-width","typeset-text-color","typeset-outline-color"].forEach(id => {
    $(id).addEventListener("change", () => {
      if (current !== "layout") return;
      try {
        runStage("layout", { input: parseEditor("pipeline-input"), silent: true })
          .then(updatePreviews)
          .catch(error => message("Preview ပြန်ရေးဆွဲမရပါ — " + error.message, true));
      } catch (error) { message(error.message, true); }
    });
  });
  $("inpainting-model").addEventListener("change", () => {
    if (current !== "remove") return;
    try {
      const input = parseEditor("pipeline-input");
      input.model = $("inpainting-model").value;
      $("pipeline-input").value = json(input);
    } catch (error) { message(error.message, true); }
  });
  $("pipeline-input").addEventListener("input", () => { updatePreviews(); if (current === "extract_translate" || current === "layout") renderStudioPairs();
    if (current === "layout") { renderBubbleGeometry(); renderDraggableBubbles(); } });
  $("pipeline-output").addEventListener("input", updatePreviews);
  document.querySelectorAll("[data-studio-stage]").forEach(button =>
    button.addEventListener("click", () => selectStage(button.dataset.studioStage).catch(error => message(error.message, true)))
  );
  $("studio-source-text").addEventListener("input", e => studioUpdateText("source", e.target.value));
  $("studio-add-pair")?.addEventListener("click", addStudioPair);
  $("studio-delete-pair")?.addEventListener("click", () => { if (studioSelectedId) deleteStudioPair(studioSelectedId); });
  $("studio-render-preview").addEventListener("click", async () => {
    try {
      const input = studioInput();
      await runStage("layout", { input, silent: true });
      updatePreviews();
      message("ပြင်ထားတဲ့ စာသားအတွဲများအတိုင်း Preview ပြန်ရေးဆွဲပြီးပါပြီ။");
    } catch (error) { message("Preview ပြန်ဆွဲမရပါ — " + error.message, true); }
  });
  $("studio-translation-text").addEventListener("input", e => studioUpdateText("translation", e.target.value));
  $("studio-font-family").addEventListener("change", e => {
    $("typeset-font-family").value = e.target.value;
    applyTypesetSettings();
    renderDraggableBubbles();
  });
  $("studio-font-refresh").addEventListener("click", () => loadSystemFonts());
  $("studio-font-size").addEventListener("change", e => {
    $("typeset-font-size").value = e.target.value;
    applyTypesetSettings();
    renderDraggableBubbles();
  });
  $("studio-undo").addEventListener("click", () => studioHistory("undo"));
  $("studio-redo").addEventListener("click", () => studioHistory("redo"));
  $("studio-fit").addEventListener("click", () => { setZoom("input", 1); setZoom("output", 1); });
  $("output-zoom-viewport").addEventListener("dragover", e => {
    if (current === "layout") e.preventDefault();
  });
  $("output-zoom-viewport").addEventListener("drop", e => {
    if (current !== "layout") return;
    e.preventDefault();
    const id = e.dataTransfer.getData("text/plain");
    const input = studioInput();
    const region = (input.regions || []).find((r, i) => String(r.bubble_id || r.id || i + 1) === id);
    if (!region) return;
    const img = $("pipeline-output-image");
    const rect = img.getBoundingClientRect();
    const scale = img.clientWidth / img.naturalWidth;
    const x = Math.max(0, Math.round((e.clientX - rect.left) / scale));
    const y = Math.max(0, Math.round((e.clientY - rect.top) / scale));
    studioSaveSnapshot();
    region.x = x - Math.round(Number(region.width || 120) / 2);
    region.y = y - Math.round(Number(region.height || 60) / 2);
    $("pipeline-input").value = json(input);
    studioSelect(id);
    renderDraggableBubbles();
  });
  // Switch between the original page and editable output without shrinking either preview.
  document.querySelectorAll("[data-preview-mode]").forEach(button => {
    button.addEventListener("click", () => {
      const mode = button.dataset.previewMode;
      document.querySelectorAll("[data-preview-panel]").forEach(panel => {
        panel.hidden = panel.dataset.previewPanel !== mode;
      });
      document.querySelectorAll("[data-preview-mode]").forEach(tab => {
        const active = tab.dataset.previewMode === mode;
        tab.classList.toggle("active", active);
        tab.setAttribute("aria-pressed", String(active));
      });
      requestAnimationFrame(() => {
        if (mode === "output" && current === "layout") renderDraggableBubbles();
      });
    });
  });
  // Native dropdown menus keep secondary tools out of the always-visible workspace.
  const workspaceMenus = [...document.querySelectorAll("#pipeline-workbench .workspace-menu")];
  workspaceMenus.forEach(menu => menu.addEventListener("toggle", () => {
    if (menu.open) workspaceMenus.forEach(other => { if (other !== menu) other.open = false; });
  }));
  document.addEventListener("pointerdown", event => {
    if (event.target.closest("#pipeline-workbench .workspace-menu")) return;
    workspaceMenus.forEach(menu => { menu.open = false; });
  });

  // Chapter changes are handled by the draft-preserving handler above.
  window.comicPipeline = { reload, selectStage, changePage };
  loadSystemFonts();
  renderStages();
})();
