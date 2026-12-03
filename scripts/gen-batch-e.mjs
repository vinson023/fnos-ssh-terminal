// 批次 E：-R 远程转发 + SOCKS5 代理链路
import fs from 'fs';

const cmds = [
  ['state', 'load', 'fnos'],
  ['open', 'https://192.168.1.100:5667/app/sshapp/'],
  ['eval', "document.querySelector('#details-button')?.click()"],
  ['eval', "document.querySelector('#proceed-link')?.click()"],
  ['wait', '4000'],

  // 重建隧道主机：-L / -R / -D 各一条
  ['eval', "fetch('/app/sshapp/api/hosts/'+state.hosts.find(h=>h.name==='隧道测试').id,{method:'DELETE'}).then(()=>'deleted')"],
  ['wait', '600'],
  ['eval', 'location.reload()'],
  ['wait', '3000'],
  ['eval', "fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'隧道测试',host:'192.168.1.100',port:2222,username:'root',auth:'password',password:'REPLACE_WITH_PASSWORD',tunnels:[{kind:'local',listenHost:'127.0.0.1',listenPort:18081,targetHost:'127.0.0.1',targetPort:5666,disabled:false},{kind:'remote',listenHost:'127.0.0.1',listenPort:18082,targetHost:'127.0.0.1',targetPort:5666,disabled:false},{kind:'dynamic',listenHost:'127.0.0.1',listenPort:11080,disabled:false}]})}).then(r=>r.json()).then(j=>JSON.stringify({id:j.host&&j.host.id,err:j.message}))"],
  ['wait', '600'],
  ['eval', 'location.reload()'],
  ['wait', '3000'],

  // 连隧道主机（带 -D，为下一步提供 SOCKS5 代理）
  ['eval', "[...document.querySelectorAll('.host-item')].find(el=>el.querySelector('.host-name').textContent.includes('隧道测试'))?.click(); 'tun'"],
  ['wait', '9000'],
  ['eval', "JSON.stringify({status:document.getElementById('conn-text').textContent,tag:document.getElementById('m-arch').textContent,tagTitle:document.getElementById('m-arch').title})"],

  // 建 SOCKS5 代理主机：经 127.0.0.1:11080 连 192.168.1.100:2222
  ['eval', "fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'SOCKS5代理测试',host:'192.168.1.100',port:2222,username:'root',auth:'password',password:'REPLACE_WITH_PASSWORD',proxy:{kind:'socks5',addr:'127.0.0.1',port:11080}})}).then(r=>r.json()).then(j=>JSON.stringify({id:j.host&&j.host.id,proxy:j.host&&j.host.proxy,err:j.message}))"],
  ['wait', '600'],
  ['eval', 'location.reload()'],
  ['wait', '3000'],
  ['eval', "[...document.querySelectorAll('.host-item')].find(el=>el.querySelector('.host-name').textContent.includes('SOCKS5代理测试'))?.click(); 'socks'"],
  ['wait', '9000'],
  ['eval', "JSON.stringify({status:document.getElementById('conn-text').textContent,host:document.getElementById('m-host').textContent,lines:[...document.querySelectorAll('.xterm-rows > div')].map(d=>d.textContent).filter(t=>t.trim()).slice(-3)})"],
];

fs.writeFileSync('D:/SSH/dist/batch-e.json', JSON.stringify(cmds));
console.log('E commands:', cmds.length);
