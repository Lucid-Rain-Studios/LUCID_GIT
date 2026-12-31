import { useLayoutEffect, useState, type RefObject } from 'react'

/** The part of a centered 400 × 360 drawing that its SVG shows, so a canvas can fill all of it sharply. */
export function useSvgBox(ref: RefObject<SVGForeignObjectElement>) {
  const [box, setBox] = useState({ pixels: [400, 360] as [number, number], width: 400, height: 360 })
  useLayoutEffect(() => {
    const svg = ref.current?.ownerSVGElement
    if (!svg) return
    const measure = () => {
      const { clientWidth, clientHeight } = svg
      if (!clientWidth || !clientHeight) return
      const scale = Math.min(clientWidth / 400, clientHeight / 360)
      setBox(old => old.pixels[0] === clientWidth && old.pixels[1] === clientHeight ? old : { pixels: [clientWidth, clientHeight], width: clientWidth / scale, height: clientHeight / scale })
    }
    const observer = new ResizeObserver(measure); observer.observe(svg); measure()
    return () => observer.disconnect()
  }, [])
  return { box, place: { x: 200 - box.width / 2, y: 180 - box.height / 2, width: box.width, height: box.height } }
}
