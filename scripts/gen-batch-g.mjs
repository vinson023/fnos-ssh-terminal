// 批次 G：编码选项生效验证 + 删除入口验证
import fs from 'fs';

const post = (obj) =>
  "fetch('/app/sshapp/api/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:" +
  JSON.stringify(JSON.stringify(obj)) +
  "}).then(r=>r.json()).then(j=>JSON.stringify({id:j.host&&j.host.id,encoding:j.host&&j.host.encoding,err:j.message}))";

const termText = "JSON.stringify([...document.querySelectorAll('.xterm-rows > div')].map(d=>d.textContent).filter(t=>t.trim()).slice(-3))";

const cmds = [
  ['state', 'load', 'fnos'],
  ['open', 'https://192.168.1.100:5667/app/sshapp/'],
  ['eval', "document.querySelector('#details-button')?.click()"],
  ['eval', "document.querySelector('#proceed-link')?.click()"],
  ['wait', '4000'],

  // 建一台 GBK 编码的主机
  ['eval', post({ name: '编码测试', host: '192.168.1.100', port: 2222, username: 'root', auth: 'password', password: 'REPLACE_WITH_PASSWORD', encoding: 'gbk', noMonitor: true })],
  ['wait', '600'],
  ['eval', 'location.reload()'],
  ['wait', '3500'],

  // 连上并输出中文：GBK 解码应当出现乱码（说明编码通道生效）
  ['eval', "[...document.querySelectorAll('.host-item')].find(el=>el.querySelector('.host-name').textContent.includes('编码测试'))?.click(); 'gbk'"],
  ['wait', '8000'],
  ['keyboard', 'type', 'echo 中文测试'],
  ['press', 'Enter'],
  ['wait', '2500'],
  ['eval', termText],

  // 打开编辑器 → 检查删除按钮 → 删除 → 确认
  ['eval', "const el=[...document.querySelectorAll('.host-item')].find(e=>e.querySelector('.host-name').textContent.includes('编码测试')); el.querySelector('.host-edit').click(); 'edit'"],
  ['wait', '700'],
  ['eval', "JSON.stringify({delVisible:!document.getElementById('host-delete').hidden,encoding:document.querySelector('[name=encoding]').value,title:document.getElementById('host-modal-title').textContent})"],
  ['eval', "document.getElementById('host-delete').click(); 'ask'"],
  ['wait', '600'],
  ['eval', "JSON.stringify({confirmOpen:!document.getElementById('confirm-modal').hidden,title:document.getElementById('confirm-title').textContent,body:document.getElementById('confirm-body').textContent.slice(0,40)})"],
  ['eval', "document.getElementById('confirm-ok').click(); 'ok'"],
  ['wait', '1500'],
  ['eval', "JSON.stringify({hostCount:document.querySelectorAll('.host-item').length,names:[...document.querySelectorAll('.host-name')].map(n=>n.textContent),editorOpen:!document.getElementById('host-modal').hidden,status:document.getElementById('conn-text').textContent})"],
];

fs.writeFileSync('D:/SSH/dist/batch-g.json', JSON.stringify(cmds));
console.log('G commands:', cmds.length);
