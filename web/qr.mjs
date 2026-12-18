// QR Model 2, version 10-M, byte mode. The caller supplies a four-module
// white border. No pairing code, URL parameters or account data belong here.
const SIZE = 57
const DATA = 216
const PARITY = 26
const VERSION_BITS = 0b001010010011010011
const FORMAT_M = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0]

// Reed–Solomon over GF(256), using x^8 + x^4 + x^3 + x^2 + 1.
function multiply(a, b) {
  let result = 0
  for (; b; b >>= 1) {
    if (b & 1) result ^= a
    a = (a << 1) ^ (a & 128 ? 0x11d : 0)
  }
  return result
}
function generator() {
  let polynomial = [1], root = 1
  for (let n = 0; n < PARITY; n++) {
    const next = [...polynomial, 0]
    polynomial.forEach((v, i) => { next[i + 1] ^= multiply(v, root) })
    polynomial = next
    root = multiply(root, 2)
  }
  return polynomial
}
const divisor = generator()
function remainder(block) {
  const work = [...block, ...Array(PARITY).fill(0)]
  for (let i = 0; i < block.length; i++) {
    const lead = work[i]
    for (let j = 0; j <= PARITY; j++) work[i + j] ^= multiply(lead, divisor[j])
  }
  return work.slice(block.length)
}
function codewords(text) {
  // 0100, 16-bit byte count, ASCII bytes, then a four-bit terminator.
  const data = [0x40, text.length >> 4]
  let high = (text.length & 15) << 4
  for (const ch of text) {
    const value = ch.charCodeAt(0)
    data.push(high | (value >> 4))
    high = (value & 15) << 4
  }
  data.push(high)
  for (let i = 0; data.length < DATA; i++) data.push(i % 2 ? 0x11 : 0xec)

  // Four 43-byte blocks and one 44-byte block. Interleave data first,
  // followed by the 26 parity bytes per block.
  const blocks = Array.from({ length: 5 }, (_, i) => data.slice(43 * i, i === 4 ? DATA : 43 * (i + 1)))
  const out = []
  for (const group of [blocks, blocks.map(remainder)]) {
    for (let i = 0; i < group[4].length; i++) {
      for (const block of group) if (i < block.length) out.push(block[i])
    }
  }
  return out
}

function layout(mask) {
  const grid = Array.from({ length: SIZE }, () => Array(SIZE).fill(null))
  function square(x, y, radius, dark) {
    for (let v = -radius; v <= radius; v++) for (let u = -radius; u <= radius; u++) {
      if (grid[y + v] && x + u >= 0 && x + u < SIZE)
        grid[y + v][x + u] = dark(Math.max(Math.abs(u), Math.abs(v)))
    }
  }
  for (const [x, y] of [[3, 3], [53, 3], [3, 53]]) square(x, y, 4, d => d <= 1 || d === 3)
  const centers = [6, 28, 50]
  for (const y of centers) for (const x of centers) {
    if (grid[y][x] === null) square(x, y, 2, d => d !== 1)
  }
  for (let i = 8; i < SIZE - 8; i++) {
    grid[6][i] ??= i % 2 === 0
    grid[i][6] ??= i % 2 === 0
  }
  for (let i = 0; i < 18; i++) {
    const x = SIZE - 11 + i % 3, y = Math.floor(i / 3)
    grid[x][y] = grid[y][x] = !!(VERSION_BITS & (1 << i))
  }
  // Two copies of format information skip the timing lines.
  const axis = [0, 1, 2, 3, 4, 5, 7, 8]
  for (let i = 0; i < 15; i++) {
    const bit = !!(FORMAT_M[mask] & (1 << i))
    if (i < 8) grid[axis[i]][8] = grid[8][SIZE - 1 - i] = bit
    else grid[8][axis[14 - i]] = grid[SIZE - 15 + i][8] = bit
  }
  grid[SIZE - 8][8] = true
  return grid
}
const masks = [
  (x, y) => (x + y) % 2,
  (x, y) => y % 2,
  x => x % 3,
  (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2,
  (x, y) => (x * y) % 2 + (x * y) % 3,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2,
  (x, y) => ((x + y) % 2 + (x * y) % 3) % 2
]
function fill(words, mask) {
  const grid = layout(mask)
  let index = 0, upward = true
  for (let right = SIZE - 1; right > 0; right -= 2) {
    if (right === 6) right-- // timing column
    for (let i = 0; i < SIZE; i++) {
      const y = upward ? SIZE - 1 - i : i
      for (let x = right; x >= right - 1; x--) {
        if (grid[y][x] !== null) continue
        const bit = !!(words[index >> 3] & (128 >> (index % 8)))
        grid[y][x] = bit !== (masks[mask](x, y) === 0)
        index++
      }
    }
    upward = !upward
  }
  return grid
}
function penalty(grid) {
  let score = 0, dark = 0
  for (let i = 0; i < SIZE; i++) {
    for (const line of [grid[i], grid.map(row => row[i])]) {
      const bits = line.map(Number).join('')
      for (const [run] of bits.matchAll(/0{5,}|1{5,}/g)) score += run.length - 2
      score += 40 * (bits.match(/(?=00001011101|10111010000)/g)?.length ?? 0)
    }
    const row = grid[i], prev = grid[i - 1]
    row.forEach((cell, j) => {
      if (cell) dark++
      if (i && j && cell === row[j - 1] && cell === prev[j] && cell === prev[j - 1]) score += 3
    })
  }
  return score + 10 * Math.floor(Math.abs(20 * dark / (SIZE * SIZE) - 10))
}

export function qrMatrix(text) {
  if (typeof text !== 'string' || text.length > DATA - 3 || !/^https:\/\/[a-z0-9\[]/i.test(text) ||
      /[^\x21-\x7e]|[?#@\\]/.test(text) || !URL.canParse(text)) throw new TypeError('手机连接地址无效或过长。')
  const words = codewords(text)
  let best, lowest = Infinity
  for (let i = 0; i < masks.length; i++) {
    const grid = fill(words, i), score = penalty(grid)
    if (score < lowest) { lowest = score; best = grid }
  }
  return best
}
