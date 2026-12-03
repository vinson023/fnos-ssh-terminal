// 批次 B：清理测试主机 → 建转发主机/跳板/隧道 → 连接验证
import fs from 'fs';

const post = (obj) =>
  "fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:" +
  JSON.stringify(JSON.stringify(obj)) +
  "}).then(r=>r.json()).then(j=>JSON.stringify({id:j.host&&j.host.id,err:j.message}))";

const clickByName = (name) =>
  "[...document.querySelectorAll('.host-item')].find(el=>el.querySelector('.host-name').textContent.includes(" +
  JSON.stringify(name) +
  "))?.click(); 'clicked'";

const readState = "JSON.stringify({status:document.getElementById('conn-text').textContent,host:document.getElementById('m-host').textContent,tag:document.getElementById('m-arch').textContent,tagTitle:document.getElementById('m-arch').title,lines:[...document.querySelectorAll('.xterm-rows > div')].map(d=>d.textContent).filter(t=>t.trim()).slice(-3)})";

const cmds = [
  ['state', 'load', 'fnos'],
  ['open', 'https://192.168.1.100:5667/app/sshapp/'],
  ['eval', "document.querySelector('#details-button')?.click()"],
  ['eval', "document.querySelector('#proceed-link')?.click()"],
  ['wait', '4000'],

  // 清掉上一轮遗留的测试主机
  ['eval', "Promise.all(state.hosts.filter(h=>/测试|转发主机/.test(h.name)).map(h=>fetch('/app/sshapp/api/hosts/'+h.id,{method:'DELETE'}))).then(()=>'cleaned')"],
  ['wait', '800'],
  ['eval', 'location.reload()'],
  ['wait', '3500'],

  // 1) 转发主机：192.168.1.100:2222（sshd 允许 TCP 转发）
  ['eval', post({ name: '转发主机', host: '192.168.1.100', port: 2222, username: 'root', auth: 'password', password: 'REPLACE_WITH_PASSWORD' })],
  ['wait', '400'],
  ['eval', 'location.reload()'],
  ['wait', '3000'],

  // 2) 跳板：127.0.0.1:22 经「转发主机」
  ['eval', "fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'跳板测试',host:'127.0.0.1',port:22,username:'root',auth:'password',password:'REPLACE_WITH_PASSWORD',proxy:{kind:'jump',jumpHostId:state.hosts.find(h=>h.name==='转发主机').id}})}).then(r=>r.json()).then(j=>JSON.stringify({id:j.host&&j.host.id,proxy:j.host&&j.host.proxy,err:j.message}))"],
  ['wait', '500'],

  // 3) 隧道：-L 127.0.0.1:18081 -> 127.0.0.1:80
  ['eval', "fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'隧道测试',host:'192.168.1.100',port:2222,username:'root',auth:'password',password:'REPLACE_WITH_PASSWORD',tunnels:[{kind:'local',listenHost:'127.0.0.1',listenPort:18081,targetHost:'127.0.0.1',targetPort:80,disabled:false}]})}).then(r=>r.json()).then(j=>JSON.stringify({id:j.host&&j.host.id,tunnels:j.host&&j.host.tunnels,err:j.message}))"],
  ['wait', '500'],
  ['eval', 'location.reload()'],
  ['wait', '3500'],

  // 连接跳板主机
  ['eval', clickByName('跳板测试')],
  ['wait', '9000'],
  ['eval', readState],

  // 连接隧道主机
  ['eval', clickByName('隧道测试')],
  ['wait', '9000'],
  ['eval', readState],
];

fs.writeFileSync('D:/SSH/dist/batch-b.json', JSON.stringify(cmds));
console.log('B commands:', cmds.length);
