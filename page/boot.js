(async () => {
  const theme = await window.magpie?.ready
  const host = location.hostname
  if (host && !['127.0.0.1','localhost','wails.localhost','[::1]'].includes(host)) {
    document.querySelector('#status').textContent = '续跑服务只在运行 Magpie 的电脑上开放，请使用桌面版。'
    return
  }
  const options = await window.magpie?.options?.get?.().catch(() => ({}))
  const port = Number(options?.port) || 3497
  location.replace('http://127.0.0.1:' + port + '/?theme=' + (theme?.dark ? 'dark' : 'light'))
})()
