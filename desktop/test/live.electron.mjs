import { app, BrowserWindow } from "electron";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

(async () => {
  const dir = await mkdtemp(join(tmpdir(), "live-control-"));
  process.env.QM_DESK_BIN = join(dir, "fixture.mjs");
  process.env.QM_DESK_CURSOR = "0";
  assert.ok(app.commandLine.hasSwitch("use-fake-device-for-media-stream"));
  await app.whenReady();
  const peer = new BrowserWindow({ show: false });
  try {
    await peer.loadURL("about:blank");
    const remote = (code) => peer.webContents.executeJavaScript(code);
    const png = await remote(
      `(()=>{const c=document.createElement('canvas');c.width=720;c.height=350;const g=c.getContext('2d');g.fillStyle='#fefefe';g.fillRect(0,0,720,350);g.fillStyle='#1b3043';g.font='bold 32px sans-serif';g.fillText('Notes',40,70);g.font='26px sans-serif';g.fillText('Saturday   /   Grocery list',40,120);g.strokeRect(40,150,640,53);g.fillText('Add an item…',61,185);return c.toDataURL().split(',')[1]})()`,
    );
    const frameFile = join(dir, "frame");
    await writeFile(frameFile, png);
    await writeFile(
      process.env.QM_DESK_BIN,
      `#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {appendFileSync,readFileSync} from 'node:fs';
createInterface({input:process.stdin}).on('line',line=>{
 const {id,cmd}=JSON.parse(line);
 if (cmd.type==='act') appendFileSync(${JSON.stringify(join(dir, "actions"))},JSON.stringify(cmd)+'\\n');
 if (cmd.type==='observe') appendFileSync(${JSON.stringify(join(dir, "captures"))},'1');
 const frame={x:10,y:20,w:720,h:350};
 const reply={apps:{apps:[{name:'Notes',pid:7,bundle_id:'test.notes'}]},windows:{windows:[{id:42,title:'Grocery list'}]},observe:{pid:7,bundle_id:'test.notes',window_id:42,frame,screenshot:{png_base64:readFileSync(${JSON.stringify(frameFile)},'utf8'),frame,width:720,height:350,pixels_per_point:1}},act:{completed:1}}[cmd.type];
 console.log(JSON.stringify({id,reply}));
});`,
      { mode: 0o700 },
    );
    const { liveWindow } = await import("../live-window.mjs");
    let enabled = false;
    liveWindow.configure(
      async (path, method, _signal, _type, body) => {
        assert.equal(path, "/api/voice/control");
        assert.equal(method, "POST");
        assert.deepEqual(Object.keys(body), ["sdp"]);
        const sdp = await remote(`(async()=>{
        window.messages=[];
        const p=window.peer=new RTCPeerConnection();
        p.ondatachannel=({channel})=>{
          const send=(data)=>channel.send(JSON.stringify(data));
          channel.onopen=()=>send({type:'session.created'});
          channel.onmessage=({data})=>{
            const m=JSON.parse(data);messages.push(m);
            if(m.type==='session.update') send({type:'session.updated'});
            if(m.type==='response.create') send({type:'response.done',response:{...m.response,status:'completed',output:messages.filter(x=>x.type==='response.create').length===3?[{type:'message',content:[{text:'Clicked.'}]}]:[{type:'function_call',status:'completed',name:'click',arguments:JSON.stringify({x:250,y:500}),call_id:'c'+messages.length}]}});
          };
        };
        await p.setRemoteDescription({type:'offer',sdp:${JSON.stringify(body.sdp)}});
        await p.setLocalDescription(await p.createAnswer());
        if(p.iceGatheringState!=='complete') await new Promise(r=>p.onicegatheringstatechange=()=>p.iceGatheringState==='complete'&&r());
        return p.localDescription.sdp;
      })()`);
        return Response.json({ sdp });
      },
      async () => true,
      (r) => r,
      async () => enabled,
    );
    await assert.rejects(liveWindow.open(assert.fail), /voice access/);
    enabled = true;
    await liveWindow.open(() => {});
    const win = BrowserWindow.getAllWindows().find((w) => w !== peer);
    const ui = (code) => win.webContents.executeJavaScript(code);
    const wait = async (code) => {
      for (let i = 0; i < 200; i++) {
        if (await ui(code)) return;
        await delay(30);
      }
      throw Error(`${code}: ${await ui("document.body.innerText")}`);
    };
    app.focus({ steal: true });
    win.focus();
    await wait("document.hasFocus() && apps.options.length===2");
    await ui(`apps.selectedIndex=1;apps.dispatchEvent(new Event('change'))`);
    await wait("!start.disabled");
    await ui(`mic.checked=true;start.click()`);
    await wait("!text.disabled");
    await ui(`text.value='Click the new item field';ask.requestSubmit()`);
    await wait("!once.disabled");
    assert.equal(await remote('messages.filter(m=>m.item?.content?.[0].type==="input_image").length'), 1);
    await assert.rejects(readFile(join(dir, "actions")), { code: "ENOENT" });
    await wait("document.hasFocus() && document.getElementById('target').hasAttribute('data-mic')");
    peer.show();
    peer.focus();
    await wait(`once.textContent==='Resume' && !document.getElementById('target').hasAttribute('data-mic')`);
    win.focus();
    await wait(`document.hasFocus() && document.getElementById('target').hasAttribute('data-mic')`);
    await ui("once.click()");
    await wait(`once.textContent==='Run once' && !once.disabled`);
    await assert.rejects(readFile(join(dir, "actions")), { code: "ENOENT" });
    await ui("once.click()");
    await wait('document.querySelector("output").textContent==="Clicked."');
    const command = JSON.parse(await readFile(join(dir, "actions"), "utf8"));
    assert.deepEqual(
      [command.app, command.window, command.actions],
      ["test.notes", 42, [{ type: "click", target: { point: { x: 180, y: 175 } } }]],
    );
    assert.equal(await readFile(join(dir, "captures"), "utf8"), "111");
    assert.equal(await remote('messages.filter(m=>m.item?.content?.[0].type==="input_image").length'), 1);
    const askWidth = async (image) => {
      await writeFile(frameFile, image);
      await ui(`text.value='Click the new item field';ask.requestSubmit()`);
      await wait("!once.disabled && document.querySelector('img').complete");
      return ui("document.querySelector('img').naturalWidth");
    };
    const [plain, noisy] = await remote(`(()=>{
      const c=document.createElement('canvas');c.width=1440;c.height=700;
      const g=c.getContext('2d'), pixels=g.createImageData(c.width,c.height);
      const frame=()=>c.toDataURL().split(',')[1];
      const plain=frame();
      for(let i=0;i<pixels.data.length;i+=65536) crypto.getRandomValues(pixels.data.subarray(i,i+65536));
      g.putImageData(pixels,0,0);return [plain,frame()];
    })()`);
    assert.ok((await askWidth(noisy)) < 1440);
    assert.equal(await askWidth(plain), 1440);
    liveWindow.close();
    assert.equal(liveWindow.active(), false);
    console.log("PASS: Electron, microphone opt-in, WebRTC, preview, selected window action, fresh image and shutdown");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
})().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
