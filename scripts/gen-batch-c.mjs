// 批次 C：连接 → 首次主机密钥确认 → 复验跳板 / 隧道
import fs from 'fs';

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

  // 跳板主机
  ['eval', clickByName('跳板测试')],
  ['wait', '5000'],
  ['eval', "JSON.stringify({modal:!document.getElementById('hostkey-modal').hidden,fp:document.getElementById('hk-fp').textContent})"],
  ['eval', "document.getElementById('hk-trust').click(); 'trusted'"],
  ['wait', '10000'],
  ['eval', readState],

  // 隧道主机
  ['eval', clickByName('隧道测试')],
  ['wait', '5000'],
  ['eval', "document.getElementById('hk-trust').click(); 'trusted'"],
  ['wait', '10000'],
  ['eval', readState],
];

fs.writeFileSync('D:/SSH/dist/batch-c.json', JSON.stringify(cmds));
console.log('C commands:', cmds.length);
