/**
 * Subsonic API 兼容层 — 单元测试脚本
 * 验证 ID 编解码、Range 解析、数据映射的纯逻辑正确性
 * 运行: node test-subsonic-logic.mjs
 */
import { encodeArtistId, decodeArtistId, encodeAlbumId, decodeAlbumId, isAlbumId, isArtistId, toChild, toArtist, toAlbum, groupArtistsByIndex } from './server/routes/subsonic/mappers.js'
import { parseByteRange } from './server/utils/range.js'

let pass = 0, fail = 0
const failures = []

function check(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) {
    pass++
    console.log(`  \u2713 ${name}`)
  } else {
    fail++
    failures.push({ name, expected: e, actual: a })
    console.log(`  \u2717 ${name}: expected ${e}, got ${a}`)
  }
}

// ========== ID 编解码 ==========
console.log('\n=== ID Codec Round-trip ===')
const specialNames = [
  'Normal Artist', 'AC/DC', 'Artist & Friends', 'Band <Name>',
  'Quote "Double"', "Quote 'Single'", 'C:\\Path\\Like',
  '中文歌手', 'emoji 🎵', '', 'a::b::c', '%20encoded',
]
for (const name of specialNames) {
  check(`artist round-trip: "${name}"`, decodeArtistId(encodeArtistId(name)), name)
}
for (const artist of specialNames) {
  for (const album of specialNames.slice(0, 5)) {
    check(`album round-trip: "${artist}" / "${album}"`, decodeAlbumId(encodeAlbumId(artist, album)), { artist, album })
  }
}
check('isAlbumId positive', isAlbumId('al-foo::bar'), true)
check('isAlbumId negative', isAlbumId('artist-foo'), false)
check('isArtistId positive', isArtistId('artist-foo'), true)
check('isArtistId negative', isArtistId('al-foo::bar'), false)

// ========== Range 解析 ==========
console.log('\n=== Range Parsing ===')
check('bytes=0-499', parseByteRange('bytes=0-499', 1000), { start: 0, end: 499 })
check('bytes=500-', parseByteRange('bytes=500-', 1000), { start: 500, end: 999 })
check('bytes=-200', parseByteRange('bytes=-200', 1000), { start: 800, end: 999 })
check('bytes=0-0', parseByteRange('bytes=0-0', 1000), { start: 0, end: 0 })
check('bytes=999-999', parseByteRange('bytes=999-999', 1000), { start: 999, end: 999 })
check('bytes=0-9999 (clamp)', parseByteRange('bytes=0-9999', 1000), { start: 0, end: 999 })
check('bytes=1000- (out of range)', parseByteRange('bytes=1000-', 1000), null)
check('bytes=500-400 (start>end)', parseByteRange('bytes=500-400', 1000), null)
check('bytes=-0 (invalid)', parseByteRange('bytes=-0', 1000), null)
check('bytes=abc-def', parseByteRange('bytes=abc-def', 1000), null)
check('bytes= (empty)', parseByteRange('bytes=', 1000), null)
check('no header', parseByteRange('', 1000), null)
check('multi-range (first only)', parseByteRange('bytes=0-499,500-999', 1000), { start: 0, end: 499 })
check('total=0', parseByteRange('bytes=0-10', 0), null)

// ========== Mappers ==========
console.log('\n=== Mappers ===')
const track = {
  trackId: 'uuid-123', filePath: '/music/artist/album/01 - Song.mp3',
  fileName: '01 - Song.mp3', format: 'mp3', duration: 240.5, size: 5000000,
  artist: 'Test Artist', album: 'Test Album', albumArtist: 'Test Artist',
  title: 'Test Song & <Special>', track: 1, year: '2024', genre: 'Rock', mtime: 1700000000000,
}
const child = toChild(track)
check('toChild id', child.id, 'uuid-123')
check('toChild title preserved', child.title, 'Test Song & <Special>')
check('toChild isDir', child.isDir, false)
check('toChild duration', child.duration, 241)
check('toChild parent is album id', isAlbumId(child.parent), true)

const artistObj = toArtist({ name: 'AC/DC', albumCount: 5 })
check('toArtist id prefix', artistObj.id.startsWith('artist-'), true)
check('toArtist name', artistObj.name, 'AC/DC')

const albumObj = toAlbum({ name: 'Back in Black', artist: 'AC/DC', trackCount: 10, duration: 2500 })
check('toAlbum id prefix', albumObj.id.startsWith('al-'), true)

const groups = groupArtistsByIndex([
  { name: 'Alpha' }, { name: 'Beta' }, { name: '#Hash' }, { name: 'Zeta' },
])
check('groupArtistsByIndex length', groups.length, 4)
check('groupArtistsByIndex # last', groups[groups.length - 1].name, '#')
check('groupArtistsByIndex first', groups[0].name, 'A')

// ========== 汇总 ==========
console.log(`\n${'='.repeat(50)}`)
console.log(`RESULTS: ${pass} passed, ${fail} failed`)
if (failures.length) {
  console.log('\nFailures:')
  for (const f of failures) console.log(`  - ${f.name}: expected ${f.expected}, got ${f.actual}`)
}
process.exit(fail > 0 ? 1 : 0)
