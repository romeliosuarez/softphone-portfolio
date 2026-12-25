const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('softphoneEngine', {
    ...ipcRenderer.sendSync('engine'),
    ringing: on => ipcRenderer.send('ringing', on),
    /** Lo último antes de cerrar la ventana: colgar y darse de baja. */
    onClosing: work => ipcRenderer.on('closing', () => work().finally(() => ipcRenderer.send('closed')))
});
