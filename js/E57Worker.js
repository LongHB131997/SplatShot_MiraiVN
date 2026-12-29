// ASTM E57 binary pages and bit-packed CompressedVector packets. File reads
// stay in the worker and are bounded even for scans larger than JS ArrayBuffers.
import { Pages, decode } from './E57Binary.js';
let pages;
self.onmessage=async ({data})=>{
  try {
    if(data.export) {
      const {encodeE57}=await import('./E57Encode.js');
      const bytes=encodeE57(data.export);
      self.postMessage({bytes},[bytes.buffer]);
    } else if(data.file) {
      pages=new Pages(data.file);
      const xml=new TextDecoder().decode(pages.read(pages.xmlStart,pages.xmlLength));
      self.postMessage({xml});
    } else {
      const result=decode(pages,data,progress=>self.postMessage({progress}));
      self.postMessage({data:result},Object.values(result).filter(ArrayBuffer.isView).map(a=>a.buffer));
    }
  } catch(e) {self.postMessage({error:e.message || String(e)});}
};
