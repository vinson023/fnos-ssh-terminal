// 批次 D：隧道目标改为 5666，验证 tunnels 帧与转发
import fs from 'fs';

const cmds = [
  ['state', 'load', 'fnos'],
  ['open', 'https://192.168.1.100:5667/app/sshapp/'],
  ['eval', "document.querySelector('#details-button')?.click()"],
  ['eval', "document.querySelector('#proceed-link')?.click()"],
  ['wait', '4000'],

  ['eval', "fetch('/app/sshapp/api/hosts/'+state.hosts.find(h=>h.name==='隧道测试').id,{method:'DELETE'}).then(()=>'deleted')"],
  ['wait', '600'],
  ['eval', 'location.reload()'],
  ['wait', '3000'],

  ['eval', "fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'隧道测试',host:'192.168.1.100',port:2222,username:'root',auth:'password',password:'REPLACE_WITH_PASSWORD',tunnels:[{kind:'local',listenHost:'127.0.0.1',listenPort:18081,targetHost:'127.0.0.1',targetPort:5666,disabled:false},{kind:'dynamic',listenHost:'127.0.0.1',listenPort:11080,disabled:false}]})}).then(r=>r.json()).then(j=>JSON.stringify({id:j.host&&j.host.id,tunnels:j.host&&j.host.tunnels,err:j.message}))"],
  ['wait', '600'],
  ['eval', 'location.reload()'],
  ['wait', '3500'],

  ['eval', "[...document.querySelectorAll('.host-item')].find(el=>el.querySelector('.host-name').textContent.includes('隧道测试'))?.click(); 'clicked'"],
  ['wait', '9000'],
  ['eval', "JSON.stringify({status:document.getElementById('conn-text').textContent,host:document.getElementById('m-host').textContent,tag:document.getElementById('m-arch').textContent,tagTitle:document.getElementById('m-arch').title,lines:[...document.querySelectorAll('.xterm-rows > div')].map(d=>d.textContent).filter(t=>t.trim()).slice(-4)})"],
];

fs.writeFileSync('D:/SSH/dist/batch-d.json', JSON.stringify(cmds));
console.log('D commands:', cmds.length);
