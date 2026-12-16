// 内存 SFTP 服务端替身（测试与 UI 验证共用）。
//
// 用 ssh2 的 Server 实现一个真的 SFTP 子系统：OPENDIR/READDIR/STAT/LSTAT/
// OPEN/READ/WRITE/CLOSE/MKDIR/RENAME/REMOVE/RMDIR/SETSTAT/READLINK/FSETSTAT。
// 协议层真跑，才有意义——纯函数全绿但 client.sftp() 打不开的情况太常见。
//
// 刻意保留的"不友好"行为（真实服务器也一样）：
//   · readdir 结果包含 . 和 ..，客户端必须自己过滤
//   · READDIR 分批返回，逼客户端循环读
//   · /secret 一律 PERMISSION_DENIED，用来验证 403 映射
//   · MKDIR 时把 S_IFDIR 或进 mode（客户端只传权限位）
import ssh2 from 'ssh2';
import net from 'node:net';

const { Server, utils } = ssh2;
const { STATUS_CODE } = utils.sftp;

export const HOME = '/home/root';
// NAS 上放用户数据的目录，也是上传弹窗 NAS 页签的默认起点
export const NAS_DIR = '/vol1/1000';

/* ═══════════════ 第二部分：内存 SFTP 服务端 ═══════════════ */

export function makeFs() {
  const now = Math.floor(Date.now() / 1000);
  const dir = (mode = 0o040755) => ({ type: 'dir', mode, uid: 0, gid: 0, mtime: now, children: new Map() });
  const file = (content = '', mode = 0o100644) => ({
    type: 'file', mode, uid: 0, gid: 0, mtime: now, content: Buffer.from(content),
  });
  const link = (target) => ({ type: 'link', mode: 0o120777, uid: 0, gid: 0, mtime: now, target });

  const root = dir();
  const put = (p, node) => {
    const parts = p.split('/').filter(Boolean);
    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const next = cur.children.get(parts[i]);
      if (!next || next.type !== 'dir') throw new Error(`fake fs: ${p} 的父目录不存在`);
      cur = next;
    }
    cur.children.set(parts[parts.length - 1], node);
  };
  const mkdir = (p, mode) => put(p, dir(mode));
  const write = (p, content, mode) => put(p, { ...file(content, mode) });

  mkdir('/home');
  mkdir(HOME);
  mkdir('/tmp');
  mkdir('/etc');
  // NAS 上的用户数据目录：上传弹窗 NAS 页签的默认起点
  mkdir('/vol1');
  mkdir(NAS_DIR);
  mkdir(`${NAS_DIR}/downloads`);
  write(`${NAS_DIR}/downloads/pkg.tgz`, 'fake tarball\n', 0o100644);
  mkdir(`${NAS_DIR}/photo`);
  write(`${NAS_DIR}/note.txt`, 'nas 用户目录\n', 0o100644);
  write('/etc/passwd', 'root:x:0:0:root:/root:/bin/sh\n', 0o100644);
  write('/home/root/readme.md', '# hello\n', 0o100644);
  write('/home/root/notes.txt', 'notes\n', 0o100600);
  write('/tmp/a.txt', 'aaaa\n');
  write('/tmp/keep.txt', 'keep\n');
  mkdir('/many');
  for (let i = 1; i <= 5; i += 1) write(`/many/f${i}.log`, `log ${i}\n`);
  mkdir('/secret', 0o040700);
  write('/secret/key.pem', 'PRIVATE\n', 0o100600);
  mkdir('/tmp/tree');
  mkdir('/tmp/tree/sub');
  write('/tmp/tree/sub/deep.txt', 'deep\n');
  put('/tmp/link-to-tree', link('/tmp/tree'));
  put('/tmp/broken-link', link('/nope'));

  return { root, put, mkdir, write };
}

function nodeAt(fsdb, abs) {
  if (abs === '/') return fsdb.root;
  const parts = abs.split('/').filter(Boolean);
  let cur = fsdb.root;
  for (const part of parts) {
    if (!cur || cur.type !== 'dir') return null;
    cur = cur.children.get(part);
  }
  return cur || null;
}

function parentOf(fsdb, abs) {
  const i = abs.lastIndexOf('/');
  return { parent: nodeAt(fsdb, i <= 0 ? '/' : abs.slice(0, i)), name: abs.slice(i + 1) };
}

export function startFakeSsh(fsdb, { port = 18331, bindHost = '127.0.0.1', failTimes = {}, onShell = null, onExec = null } = {}) {
  const { private: hostKey } = utils.generateKeyPairSync('ed25519');
  const stats = { sftpChannels: 0, ops: [] };
  // 故意让某些路径前 N 次 OPEN 失败，用来验证客户端的自动重试。
  // 真机上"偶发 EIO / 服务器忙"就是这个形状：第一次失败，第二次成功。
  const failLeft = new Map(Object.entries(failTimes).map(([k, v]) => [k, Number(v) || 0]));

  const resolve = (p) => {
    if (!p || p === '.') return HOME;
    if (!p.startsWith('/')) return `${HOME}/${p}`;
    return p;
  };

  const attrsOf = (node) => ({
    mode: node.mode, uid: node.uid, gid: node.gid,
    size: node.type === 'dir' ? 4096 : node.type === 'link' ? node.target.length : node.content.length,
    atime: node.mtime, mtime: node.mtime,
  });

  /** 跟随符号链接（STAT 语义）；LSTAT 不跟随。 */
  const follow = (abs, depth = 0) => {
    const node = nodeAt(fsdb, abs);
    if (!node || node.type !== 'link') return node;
    if (depth > 8) return null;
    const target = node.target.startsWith('/')
      ? node.target
      : `${abs.slice(0, abs.lastIndexOf('/')) || ''}/${node.target}`;
    return follow(target, depth + 1);
  };

  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => { /* 清理阶段的对端重置，测试不关心 */ });
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => {
      // direct-tcpip：隧道（-L / -D）靠它把流量送出去。真去连目标，才能验证
      // "上下行算在哪一侧""停止后连接是否真断"这类语义。
      client.on('tcpip', (accept, reject, info) => {
        let stream;
        try {
          stream = accept();
        } catch {
          return;
        }
        const sock = net.connect(info.destPort, info.destIP);
        stats.tcpip = (stats.tcpip || 0) + 1;
        sock.on('connect', () => {
          sock.pipe(stream).pipe(sock);
          const bye = () => { sock.destroy(); stream.destroy?.(); };
          stream.on('close', bye);
          sock.on('close', bye);
          sock.on('error', bye);
          stream.on('error', bye);
        });
        sock.on('error', () => stream.destroy?.());
      });

      // onShell / onExec 是给「商店截图」脚本用的口子：那里要的不是断言用的假 shell，
      // 而是能吐出像真机一样的提示符与命令输出的演示 shell，以及能应答监控采集的
      // exec 通道。不传这两个回调时，下面一切行为与原来逐字节一致。
      client.on('session', (accept) => {
        const sess = accept();
        sess.on('pty', (a) => a && a());
        if (typeof onExec === 'function') {
          sess.on('exec', (acceptExec, rejectExec, info) => {
            const stream = acceptExec();
            onExec(stream, (info && info.command) || '');
          });
        }
        sess.on('shell', (acceptShell) => {
          const stream = acceptShell();
          if (typeof onShell === 'function') { onShell(stream); return; }
          stream.write('FAKE-SHELL-READY\r\n');
          // readline 的 Ctrl+L（0x0c）：清屏 + 把提示符重画到左上角。真机 bash 就是
          // 这么响应的。假 shell 若不回这一下，"点清屏后提示符还在"就只能靠猜——
          // 而那正是这个按钮存在的理由（只清本地缓冲区的话，提示符会一起消失）。
          const PROMPT = 'root@fake:~# ';
          // 真 PTY 的 echoctl 会把控制字节显示成 ^X，不会把裸 ESC/DEL 回灌给终端。
          // 原样回显一整串控制键会在 xterm 解析器里留下未闭合状态，测试里表现为
          // "Parsing error"——那是假 SSH 的失真，不是产品缺陷。这里对齐真机行为。
          stream.on('data', (d) => {
            const out = [];
            for (const b of d) {
              if (b === 12) { out.push(...Buffer.from(`\x1b[H\x1b[2J${PROMPT}`)); continue; }
              if (b === 127) out.push(94, 63);          // DEL -> ^?
              else if (b < 32 && b !== 10 && b !== 13 && b !== 9) out.push(94, b + 64);
              else out.push(b);                          // 可打印 ASCII、UTF-8 高位字节、换行/回车/Tab
            }
            stream.write(Buffer.from(out));
          });
        });
        // subsystem 请求是「会话通道」上的事件，不是 client 上的——
        // 挂错地方的表现就是 client.sftp() 永远收到 Channel open failure。
        sess.on('sftp', (acceptSftp) => {
          stats.sftpChannels += 1;
          buildSftp(acceptSftp());
        });
      });

      const buildSftp = (srv) => {
        const handles = new Map();
        let seq = 1;

        const deny = (reqid) => srv.status(reqid, STATUS_CODE.PERMISSION_DENIED);
        // 统一模拟一个"没权限"的区域，用来验证 403 映射
        const guarded = (p) => resolve(p) === '/secret' || resolve(p).startsWith('/secret/');

        // realpath 必须解开符号链接（OpenSSH 的 realpath 就是 canonicalize）：
        // 只回显输入路径的话，"先 realpath 再写"的代码在真机上对、在替身上错
        const canon = (abs, depth = 0) => {
          const node = nodeAt(fsdb, abs);
          if (!node || node.type !== 'link' || depth > 8) return abs;
          const t = node.target.startsWith('/')
            ? node.target
            : `${abs.slice(0, abs.lastIndexOf('/')) || ''}/${node.target}`;
          return canon(t, depth + 1);
        };

        srv.on('REALPATH', (reqid, p) => {
          const abs = canon(resolve(p));
          srv.name(reqid, [{ filename: abs, longname: abs, attrs: {} }]);
        });

        srv.on('STAT', (reqid, p) => {
          if (guarded(p)) return deny(reqid);
          const node = follow(resolve(p));
          if (!node) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          stats.ops.push(`stat:${resolve(p)}`);
          return srv.attrs(reqid, attrsOf(node));
        });

        srv.on('LSTAT', (reqid, p) => {
          if (guarded(p)) return deny(reqid);
          const node = nodeAt(fsdb, resolve(p));
          if (!node) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          return srv.attrs(reqid, attrsOf(node));
        });

        srv.on('READLINK', (reqid, p) => {
          const node = nodeAt(fsdb, resolve(p));
          if (!node || node.type !== 'link') return srv.status(reqid, STATUS_CODE.FAILURE);
          return srv.name(reqid, [{ filename: node.target, longname: node.target, attrs: {} }]);
        });

        srv.on('OPENDIR', (reqid, p) => {
          if (guarded(p)) return deny(reqid);
          const abs = resolve(p);
          const node = nodeAt(fsdb, abs);
          if (!node) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          if (node.type !== 'dir') return srv.status(reqid, STATUS_CODE.FAILURE);
          const id = seq;
          seq += 1;
          handles.set(id, {
            dir: abs,
            // 真实服务器也包含 . 和 ..，客户端必须自己过滤——这里刻意保留
            items: [
              { name: '.', node },
              { name: '..', node: fsdb.root },
              ...[...node.children.entries()].map(([name, child]) => ({ name, node: child })),
            ],
            index: 0,
          });
          return srv.handle(reqid, Buffer.from(String(id)));
        });

        srv.on('READDIR', (reqid, handle) => {
          const h = handles.get(Number(handle.toString()));
          if (!h) return srv.status(reqid, STATUS_CODE.FAILURE);
          const batch = h.items.slice(h.index, h.index + 3); // 故意分批，逼客户端循环读
          h.index += batch.length;
          if (batch.length) {
            srv.name(reqid, batch.map(({ name, node }) => ({
              filename: name,
              longname: `${node.mode.toString(8)} 1 root root ${attrsOf(node).size} Jan 1 00:00 ${name}`,
              attrs: attrsOf(node),
            })));
          } else {
            srv.status(reqid, STATUS_CODE.EOF);
          }
        });

        srv.on('CLOSE', (reqid, handle) => {
          handles.delete(Number(handle.toString()));
          srv.status(reqid, STATUS_CODE.OK);
        });

        /* 文件句柄：下载走 OPEN+READ，上传走 OPEN+WRITE，CLOSE 复用上面的删除逻辑 */
        srv.on('OPEN', (reqid, p, pflags, attrs) => {
          if (guarded(p)) return deny(reqid);
          const abs = resolve(p);
          const left = failLeft.get(abs) || 0;
          if (left > 0) {
            failLeft.set(abs, left - 1);
            stats.ops.push(`failopen:${abs}`);
            return srv.status(reqid, STATUS_CODE.FAILURE);
          }
          const flags = Number(pflags) || 0;
          const wantWrite = (flags & 0x00000002) !== 0;
          const creat = (flags & 0x00000008) !== 0;
          const trunc = (flags & 0x00000010) !== 0;
          const excl = (flags & 0x00000020) !== 0;

          // open(2) 跟随符号链接：真实 sshd 上 cat /tmp/link 读的是目标，
          // 替身不照做的话，"经链接编辑"这类用例会被假服务器误判成失败
          let node = follow(abs);
          if (!node) {
            if (!creat) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
            const { parent, name } = parentOf(fsdb, abs);
            if (!parent || parent.type !== 'dir') return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
            node = {
              type: 'file', mode: 0o100000 | ((attrs?.mode || 0o644) & 0o7777),
              uid: 0, gid: 0, mtime: Math.floor(Date.now() / 1000), content: Buffer.alloc(0),
            };
            parent.children.set(name, node);
            stats.ops.push(`create:${abs}`);
          } else {
            if (excl) return srv.status(reqid, STATUS_CODE.FAILURE);
            if (node.type !== 'file') return srv.status(reqid, STATUS_CODE.FAILURE);
            if (trunc && wantWrite) {
              node.content = Buffer.alloc(0);
              node.mtime = Math.floor(Date.now() / 1000);
            }
          }
          const id = seq;
          seq += 1;
          handles.set(id, { file: abs, node, index: 0 });
          return srv.handle(reqid, Buffer.from(String(id)));
        });

        srv.on('READ', (reqid, handle, offset, length) => {
          const h = handles.get(Number(handle.toString()));
          if (!h || !h.node) return srv.status(reqid, STATUS_CODE.FAILURE);
          const buf = h.node.content;
          if (offset >= buf.length) return srv.status(reqid, STATUS_CODE.EOF);
          const end = Math.min(buf.length, offset + length);
          return srv.data(reqid, buf.subarray(offset, end));
        });

        srv.on('WRITE', (reqid, handle, offset, data) => {
          const h = handles.get(Number(handle.toString()));
          if (!h || !h.node) return srv.status(reqid, STATUS_CODE.FAILURE);
          const need = offset + data.length;
          if (h.node.content.length < need) {
            const grown = Buffer.alloc(need);
            h.node.content.copy(grown);
            h.node.content = grown;
          }
          data.copy(h.node.content, offset);
          h.node.mtime = Math.floor(Date.now() / 1000);
          return srv.status(reqid, STATUS_CODE.OK);
        });

        // createWriteStream 打开后会 fchmod；不实现它的话请求会一直悬着，
        // 直到我们自己的 15s 超时（测试会变成"莫名其妙很慢"）
        srv.on('FSETSTAT', (reqid, handle, attrs) => {
          const h = handles.get(Number(handle.toString()));
          if (!h || !h.node) return srv.status(reqid, STATUS_CODE.FAILURE);
          if (attrs && Number.isFinite(attrs.mode)) h.node.mode = (h.node.mode & 0o170000) | (attrs.mode & 0o7777);
          return srv.status(reqid, STATUS_CODE.OK);
        });

        srv.on('MKDIR', (reqid, p, attrs) => {
          if (guarded(p)) return deny(reqid);
          const abs = resolve(p);
          if (nodeAt(fsdb, abs)) return srv.status(reqid, STATUS_CODE.FAILURE);
          const { parent, name } = parentOf(fsdb, abs);
          if (!parent || parent.type !== 'dir') return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          // 真实服务器会把 S_IFDIR 或进 attrs.mode（客户端只传权限位），
          // 不补这一位读回来就认不出是目录——测试替身必须照做
          parent.children.set(name, {
            type: 'dir', mode: 0o040000 | ((attrs?.mode || 0o755) & 0o7777), uid: 0, gid: 0,
            mtime: Math.floor(Date.now() / 1000), children: new Map(),
          });
          stats.ops.push(`mkdir:${abs}`);
          return srv.status(reqid, STATUS_CODE.OK);
        });

        srv.on('RENAME', (reqid, from, to) => {
          const a = resolve(from);
          const b = resolve(to);
          const node = nodeAt(fsdb, a);
          if (!node) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          const existing = nodeAt(fsdb, b);
          if (existing) {
            // POSIX rename 语义：目标是文件时原子覆盖（OpenSSH 的 sftp-server
            // 就是这么做的，编辑器保存依赖它）；目录不覆盖，避免造出悬空子树
            if (node.type !== 'file' || existing.type !== 'file') {
              return srv.status(reqid, STATUS_CODE.FAILURE);
            }
            const victim = parentOf(fsdb, b);
            victim.parent.children.delete(victim.name);
          }
          const { parent, name } = parentOf(fsdb, a);
          if (!parent) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          parent.children.delete(name);
          const dst = parentOf(fsdb, b);
          if (!dst.parent) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          dst.parent.children.set(dst.name, node);
          stats.ops.push(`rename:${a}->${b}`);
          return srv.status(reqid, STATUS_CODE.OK);
        });

        srv.on('REMOVE', (reqid, p) => {
          if (guarded(p)) return deny(reqid);
          const abs = resolve(p);
          const node = nodeAt(fsdb, abs);
          if (!node) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          if (node.type === 'dir') return srv.status(reqid, STATUS_CODE.FAILURE);
          parentOf(fsdb, abs).parent.children.delete(parentOf(fsdb, abs).name);
          stats.ops.push(`unlink:${abs}`);
          return srv.status(reqid, STATUS_CODE.OK);
        });

        srv.on('RMDIR', (reqid, p) => {
          if (guarded(p)) return deny(reqid);
          const abs = resolve(p);
          const node = nodeAt(fsdb, abs);
          if (!node) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          if (node.type !== 'dir') return srv.status(reqid, STATUS_CODE.FAILURE);
          if (node.children.size) return srv.status(reqid, STATUS_CODE.FAILURE);
          parentOf(fsdb, abs).parent.children.delete(parentOf(fsdb, abs).name);
          stats.ops.push(`rmdir:${abs}`);
          return srv.status(reqid, STATUS_CODE.OK);
        });

        srv.on('SETSTAT', (reqid, p, attrs) => {
          const node = nodeAt(fsdb, resolve(p));
          if (!node) return srv.status(reqid, STATUS_CODE.NO_SUCH_FILE);
          // SETSTAT 只带权限位，文件类型位必须保留（丢掉类型位就变成 unknown 了）
          if (attrs && Number.isFinite(attrs.mode)) node.mode = (node.mode & 0o170000) | (attrs.mode & 0o7777);
          stats.ops.push(`setstat:${resolve(p)}:${(node.mode & 0o7777).toString(8)}`);
          return srv.status(reqid, STATUS_CODE.OK);
        });
      };
    });
  });

  return new Promise((resolve, reject) => {
    const onErr = (e) => reject(e);
    server.once('error', onErr);
    server.listen(port, bindHost, () => {
      server.off('error', onErr);
      resolve({ server, stats });
    });
  });
}

/** 只开 shell、拒绝 sftp 子系统的服务器：模拟 sshd 没配 Subsystem sftp 的目标机 */
export function startFakeSshNoSftp({ port = 18332 } = {}) {
  const { private: hostKey } = utils.generateKeyPairSync('ed25519');
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => { /* ignore */ });
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => {
      client.on('session', (accept) => {
        const sess = accept();
        sess.on('pty', (a) => a && a());
        sess.on('shell', (acceptShell) => {
          const stream = acceptShell();
          stream.write('NO-SFTP-HERE\r\n');
        });
        sess.on('sftp', (accept, reject) => reject());
      });
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
