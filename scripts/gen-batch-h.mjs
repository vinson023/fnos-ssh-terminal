// 批次 H：清理测试主机并做最终回归
import fs from 'fs';

const cmds = [
  ['state', 'load', 'fnos'],
  ['open', 'https://192.168.1.100:5667/app/sshapp/'],
  ['eval', "document.querySelector('#details-button')?.click()"],
  ['eval', "document.querySelector('#proceed-link')?.click()"],
  ['wait', '4000'],

  // 只删本轮造的测试主机
  ['eval', "Promise.all(state.hosts.filter(h=>['转发主机','跳板测试','隧道测试','SOCKS5代理测试','密钥测试','编码测试'].includes(h.name)).map(h=>fetch('/app/sshapp/api/hosts/'+h.id,{method:'DELETE'}))).then(r=>'deleted '+r.length)"],
  ['wait', '1000'],
  ['eval', 'location.reload()'],
  ['wait', '3500'],
  ['eval', "JSON.stringify([...document.querySelectorAll('.host-name')].map(n=>n.textContent))"],

  // 回归：连原有主机，跑一条命令
  ['eval', "document.querySelectorAll('.host-item')[0].click(); 'go'"],
  ['wait', '7000'],
  ['keyboard', 'type', 'echo REGRESSION-OK-2'],
  ['press', 'Enter'],
  ['wait', '2500'],
  ['eval', "JSON.stringify({status:document.getElementById('conn-text').textContent,host:document.getElementById('m-host').textContent,cpu:document.getElementById('val-cpu').textContent,mem:document.getElementById('val-mem').textContent,lines:[...document.querySelectorAll('.xterm-rows > div')].map(d=>d.textContent).filter(t=>t.trim()).slice(-3)})"],
  ['screenshot', 'D:/SSH/shots/12-final.png'],
];

fs.writeFileSync('D:/SSH/dist/batch-h.json', JSON.stringify(cmds));
console.log('H commands:', cmds.length);
