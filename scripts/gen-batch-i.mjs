// 批次 I：恢复被误删的原有主机「测试弹窗」
import fs from 'fs';

const cmds = [
  ['state', 'load', 'fnos'],
  ['open', 'https://192.168.1.100:5667/app/sshapp/'],
  ['eval', "document.querySelector('#details-button')?.click()"],
  ['eval', "document.querySelector('#proceed-link')?.click()"],
  ['wait', '4000'],
  ['eval', "state.hosts.some(h=>h.name==='测试弹窗') ? 'exists' : fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'测试弹窗',host:'192.168.1.100',port:22,username:'root',auth:'password',password:'REPLACE_WITH_PASSWORD'})}).then(r=>r.json()).then(j=>JSON.stringify({id:j.host&&j.host.id,err:j.message}))"],
  ['wait', '800'],
  ['eval', 'location.reload()'],
  ['wait', '3500'],
  ['eval', "JSON.stringify([...document.querySelectorAll('.host-name')].map(n=>n.textContent))"],
];

fs.writeFileSync('D:/SSH/dist/batch-i.json', JSON.stringify(cmds));
console.log('I commands:', cmds.length);
