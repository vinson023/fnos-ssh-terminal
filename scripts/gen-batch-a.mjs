// 批次 A：验证 termType 传递 + 跳板机链路
import fs from 'fs';

const cmds = [
  ['state', 'load', 'fnos'],
  ['open', 'https://192.168.1.100:5667/app/sshapp/'],
  ['eval', "document.querySelector('#details-button')?.click()"],
  ['eval', "document.querySelector('#proceed-link')?.click()"],
  ['wait', '4000'],

  // 连最后一台（密钥测试，termType=vt100），验证 $TERM
  ['eval', "document.querySelectorAll('.host-item')[document.querySelectorAll('.host-item').length-1].click(); 'k'"],
  ['wait', '6000'],
  ['keyboard type', 'echo TERM=$TERM'],
  ['press', 'Enter'],
  ['wait', '2000'],
  ['eval', "JSON.stringify([...document.querySelectorAll('.xterm-rows > div')].map(d=>d.textContent).filter(t=>t.trim()).slice(-3))"],

  // 建一台走跳板机的主机：目标 127.0.0.1:22，经 state.hosts[0] 转发
  ['eval', "fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'跳板测试',host:'127.0.0.1',port:22,username:'root',auth:'password',password:'REPLACE_WITH_PASSWORD',proxy:{kind:'jump',jumpHostId:state.hosts[0].id}})}).then(r=>r.json()).then(j=>JSON.stringify({id:j.host&&j.host.id,proxy:j.host&&j.host.proxy,err:j.message}))"],
  ['wait', '800'],
  ['eval', 'location.reload()'],
  ['wait', '3500'],
  ['eval', "document.querySelectorAll('.host-item')[document.querySelectorAll('.host-item').length-1].click(); 'jump'"],
  ['wait', '8000'],
  ['eval', "JSON.stringify({status:document.getElementById('conn-text').textContent,host:document.getElementById('m-host').textContent,lines:[...document.querySelectorAll('.xterm-rows > div')].map(d=>d.textContent).filter(t=>t.trim()).slice(-3)})"],
];

fs.writeFileSync('D:/SSH/dist/batch-a.json', JSON.stringify(cmds));
console.log('A commands:', cmds.length);
