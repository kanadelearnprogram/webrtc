Function to make canonical fast path.

In messaging handler replace relay forwarding:

      if (!room?.receiver || rooms.get(room.code) !== room) return invalid()
      const isSender = room.sender === peer
      if ((request.type === 'offer' && !isSender) || (request.type === 'answer' && isSender)) return invalid()
      const target = isSender ? room.receiver : room.sender
      // FAST PATH: relay frames whose validated form equals the received JSON text.
      const raw = request.type === 'ice-candidate' ? undefined : data.toString()
      if (raw !== undefined && isCanonical(request, raw)) {
        if (target.socket.readyState === WebSocket.OPEN) target.socket.send(raw)
      } else {
        send(target.socket, request)
      }
      if (request.type === 'ice-candidate') { ... }