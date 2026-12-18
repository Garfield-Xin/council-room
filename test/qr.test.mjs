import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { qrMatrix } from '../web/qr.mjs'

const host = 'node.example.invalid:8443'
const base = 'https://' + host + '/'

test('QR output is a fresh row-major boolean grid without a quiet zone', () => {
  const grid = qrMatrix(base)
  assert.equal(grid.length, 57)
  assert.ok(grid.every(row => row.length === 57 && row.every(cell => typeof cell === 'boolean')))
  assert.equal(new Set(grid).size, grid.length)
  assert.ok(grid[0][0] && grid[0][56] && grid[56][0])
  assert.ok(grid[49][8])
  const independent = qrMatrix(base)
  assert.deepEqual(independent, grid)
  grid[0][0] = false
  assert.ok(independent[0][0] && qrMatrix(base)[0][0])
})

test('all eight masks match independent version 10-M byte-mode matrices', () => {
  // SHA-256 of row-major 0/1 bytes from qrcode 1.5.4, forced to the mask
  // given by each row's index. No external encoder is needed to run this test.
  const vectors = [
    ['a', 34, 'a927f5346f4793f36546427e9086678a2cbc258c444d15322b59e1664355d5bb'],
    ['a', 190, 'a60f23e16e6722cbec2d58f4fa40f1fcafe6443a36208cf5411ae08c20897077'],
    ['1', 190, 'd7d77c82f353005a45b4b38dbf88c9950a539ef138b77a92d206b0bc013f91c4'],
    ['Y', 128, '0444e007da153e43d8d4c8e94c7cfd3c4f6f3201cf83fc878392a43ec38d7d45'],
    ['/', 190, '56950ff5fb971ad6b2c3da5acd58ac34f1a87d9b0e9495f045523e377f2336df'],
    ['.', 85, '40dbe0384800a804ee5fafdf22fd9fc8a0339909635be153dc57f82c6d66021c'],
    ['w', 213, '6dd18c92ed4e18bb7434e290b80aaee3881af8b0ebcfd6b51a643d49af0fbb18'],
    ['y', 172, '6ebfacea95c47087eb7ff47a4f408f619820a8cefb006c9e673daf4daf4e41c5']
  ]
  for (const [char, bytes, expected] of vectors) {
    const grid = qrMatrix(base.padEnd(bytes, char))
    const digest = createHash('sha256').update(Uint8Array.from(grid.flat(), Number)).digest('hex')
    assert.equal(digest, expected)
  }
})

test('QR address accepts plain HTTPS endpoints but rejects credentials, fragments, parameters and overflow', () => {
  for (const text of ['https://' + host, base + 'phone', base.padEnd(213, 'a')]) assert.doesNotThrow(() => qrMatrix(text))
  for (const text of [
    null, 42, {}, '', 'https://', 'http://' + host, 'https://' + host + ':1',
    'https://'+ 'user:pass@' + host, 'https://' + '@' + host, base + '?pair=123', base + '#open',
    base + ' space', base + '\n', base + '\\', base + '外部', base.padEnd(214, 'z')
  ]) assert.throws(() => qrMatrix(text), { name: 'TypeError', message: '手机连接地址无效或过长。' })
})
