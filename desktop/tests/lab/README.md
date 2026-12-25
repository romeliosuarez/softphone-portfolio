# Llamadas de prueba con un servidor SIP real

Kamailio hace de servidor y baresip de otro teléfono: es el usuario 200, contesta solo y manda un tono. Todo escucha en `127.0.0.1`.

```sh
sudo apt install kamailio kamailio-websocket-modules baresip-core
sudo systemctl disable --now kamailio   # el del sistema no hace falta

# desde esta carpeta, cada uno en su terminal
kamailio -DD -E -f kamailio.cfg -Y /tmp -P /tmp/softphone-kamailio.pid
baresip -f baresip

# y desde desktop/
npm run test:calls              # o: npm run test:calls -- incoming
```

Para probar a mano en la app: servidor `127.0.0.1`, puerto `5080`, usuario `100`, contraseña `secret` y, en «Más opciones», dominio `lab.test`. Llama al `200`.
