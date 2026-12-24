import {readToolTurn,ToolProbeError} from "./probe-tool-stream";

function messageText(item:unknown):string {
  const message=item as {type?:string;content?:unknown};
  if(message?.type!=="message" || !Array.isArray(message.content)) return "";
  return message.content.map(p=>p?.type==="output_text" && typeof p.text==="string"?p.text:"").join("");
}

// Responses may repeat the same text as deltas, completed parts, items and a final snapshot.
// Keep only assistant output text. Never include reasoning, tool data or error messages.
export async function readDrawing(response:Response,save:(text:string)=>void) {
  const items=new Map<number,Map<number,string>>();
  const combine=()=>[...items.values()].flatMap(parts=>[...parts.values()]).join("");
  let tail="", saved="", last=Date.now(), failure:string|undefined, final="";
  function checkpoint(text:string){
    if(text && text!==saved) {
      save(text);
      saved=text;
      last=Date.now();
    }
  }
  try {
    const output=await readToolTurn(response,undefined,4*1024*1024,event=>{
      const index=Number(event.output_index??0);
      const part=Number(event.content_index??0);
      const parts=items.get(index)??new Map<number,string>();
      if(event.type==="response.output_text.delta" && typeof event.delta==="string"){
        const text=(parts.get(part)??"")+event.delta;
        parts.set(part,text);
        items.set(index,parts);
        tail=(tail+event.delta).slice(-64);
        if(Date.now()-last>=5000 || /<\/svg\s*>|&lt;\/svg&gt;/i.test(tail)) { checkpoint(combine()); tail=""; }
        return;
      }
      if(event.type==="response.output_text.done" && typeof event.text==="string" && event.text){
        parts.set(part,event.text);
        items.set(index,parts);
      } else if(event.type==="response.output_item.done"){
        const text=messageText(event.item);
        if(!text) return;
        items.set(index,new Map([[0,text]]));
      } else if(event.type==="response.failed" || event.type==="response.incomplete"){
        const snapshot=event.response as {output?:unknown};
        if(Array.isArray(snapshot?.output)) final=snapshot.output.map(messageText).join("");
        return;
      } else return;
      checkpoint(combine());
    });
    final=output.map(messageText).join("");
  } catch(error) {
    if(!(error instanceof ToolProbeError) || error.message==="drawing_store_failed") throw error;
    failure=error.message;
  }
  const streamed=combine();
  const text=final || streamed;
  checkpoint(text);
  return {text,failure,streamed};
}
