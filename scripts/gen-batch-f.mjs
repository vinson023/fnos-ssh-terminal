// 批次 F：SOCKS5 代理链路（依赖「隧道测试」会话提供的 -D 代理）
import fs from 'fs';

const readState = "JSON.stringify({status:document.getElementById('conn-text').textContent,host:document.getElementById('m-host').textContent,tag:document.getElementById('m-arch').textContent,lines:[...document.querySelectorAll('.xterm-rows > div')].map(d=>d.textContent).filter(t=>t.trim()).slice(-3)})";

const cmds = [
  ['state', 'load', 'fnos'],
  ['open', 'https://192.168.1.100:5667/app/sshapp/'],
  ['eval', "document.querySelector('#details-button')?.click()"],
  ['eval', "document.querySelector('#proceed-link')?.click()"],
  ['wait', '4000'],

  // 先起隧道会话，拿到 127.0.0.1:11080 这个 SOCKS5
  ['eval', "[...document.querySelectorAll('.host-item')].find(el=>el.querySelector('.host-name').textContent.includes('隧道测试'))?.click(); 'tun'"],
  ['wait', '8000'],
  ['eval', readState],

  // 再连 SOCKS5 代理主机
  ['eval', "[...document.querySelectorAll('.host-item')].find(el=>el.querySelector('.host-name').textContent.includes('SOCKS5代理测试'))?.click(); 'socks'"],
  ['wait', '10000'],
  ['eval', readState],
];

fs.writeFileSync('D:/SSH/dist/batch-f.json', JSON.stringify(cmds));
console.log('F commands:', cmds.length);
