// Magpie routes provider/model IDs. Codex's modelProvider remains the local
// gateway configured on this computer. No credentials or endpoints from mail.
export function modelId(id) {
  return typeof id==='string' && id.length<=160 &&
    /^[\w][\w.-]{0,47}\/[\w][\w.:+-]*(?:\/[\w][\w.:+-]*)*$/.test(id) &&
    !/^(?:auto\/)|(?:^|\/)(?:sk-|gh[pousr]_|github_pat_)|MP-[a-f0-9]{32}/i.test(id)
}

export function catalog(data) {
  const rows=Array.isArray(data)?data:data?.data
  if(!Array.isArray(rows))throw Error('模型清单不可用')
  return [...new Set(rows.filter(x=>modelId(x?.id) && x.tool_call!==false && x.disabled!==true &&
    (!x.type || x.type==='model')).map(x=>x.id))].sort((a,b)=>a.localeCompare(b,'en',{numeric:true}))
}

export async function getModels(port) {
  const response=await fetch('http://127.0.0.1:'+port+'/v1/models',{
    redirect:'error',signal:AbortSignal.timeout(10000),cache:'no-store',
    headers:process.env.MAGPIE_LOCAL_KEY?{Authorization:'Bearer '+process.env.MAGPIE_LOCAL_KEY}:{}
  })
  if(!response.ok)throw Error('模型清单不可用')
  return catalog(await response.json())
}
