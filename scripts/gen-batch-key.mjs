// 生成 agent-browser batch 的 stdin JSON（避免 shell 引号地狱）
import fs from 'fs';

const key = fs.readFileSync('D:/SSH/dist/testkey.pem', 'utf8').trim();

function postHost(obj) {
  const body = JSON.stringify(obj);
  return "fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:" +
    JSON.stringify(body) +
    "}).then(r=>r.json()).then(j=>JSON.stringify(j).slice(0,300))";
}

const keyHost = postHost({
  name: '密钥测试',
  host: '192.168.1.100',
  port: 22,
  username: 'root',
  auth: 'key',
  privateKey: key,
  rememberPassword: true,
  noMonitor: false,
  termType: 'vt100',
});

const cmds = [
  ['state', 'load', 'fnos'],
  ['open', 'https://192.168.1.100:5667/app/sshapp/'],
  ['eval', "document.querySelector('#details-button')?.click()"],
  ['eval', "document.querySelector('#proceed-link')?.click()"],
  ['wait', '4000'],
  ['eval', keyHost],
  ['wait', '800'],
  ['eval', 'location.reload()'],
  ['wait', '3500'],
  ['eval', "document.querySelectorAll('.host-item').length"],
  ['eval', "document.querySelectorAll('.host-item')[document.querySelectorAll('.host-item').length-1].click(); 'connect-key'"],
  ['wait', '7000'],
  ['eval', "JSON.stringify({status:document.getElementById('conn-text').textContent,host:document.getElementById('m-host').textContent,tag:document.getElementById('m-arch').textContent,lines:[...document.querySelectorAll('.xterm-rows > div')].map(d=>d.textContent).filter(t=>t.trim()).slice(-3)})"],
];

fs.writeFileSync('D:/SSH/dist/batch.json', JSON.stringify(cmds));
console.log('commands:', cmds.length);
