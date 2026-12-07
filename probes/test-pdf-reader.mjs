// Offline test harness: exercise the extractor outside DSH.
import { definition } from 'file:///C:/Users/kevin/repos/dshtools/dsh-pdf-reader/index.js'

const pdfs = [
  'C:\\Users\\kevin\\OneDrive\\Documents\\deepseek-harness\\default-workspace\\pdf\\HyperDeckEthernetProtocol.pdf',
  'C:\\Users\\kevin\\OneDrive\\Documents\\deepseek-harness\\default-workspace\\pdf\\RESTAPIForHyperDeck.pdf',
]

for (const pdf of pdfs) {
  const t0 = performance.now()
  try {
    const r = await definition.execute({ input: pdf })
    const chars = r.pages.reduce((s, p) => s + p.text.length, 0)
    console.log(`\n=== ${pdf.split('\\').pop()} pages=${r.pageCount} chars=${chars} truncated=${r.truncated} in ${(performance.now() - t0).toFixed(0)}ms`)
    for (const p of r.pages.slice(0, 2)) {
      console.log(`--- page ${p.page} (${p.text.length} chars) ---`)
      console.log(p.text.slice(0, 500))
    }
    const spot = r.pages.find((p) => p.page === 5) ?? r.pages[1]
    if (spot) {
      console.log(`--- spot page ${spot.page} ---`)
      console.log(spot.text.slice(0, 400))
    }
  } catch (error) {
    console.log(`\n=== ${pdf} FAILED: ${error.message}`)
  }
}
