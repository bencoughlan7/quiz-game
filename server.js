// server.js - Quiz Game Server
const express = require("express")
const http = require("http")
const socketIo = require("socket.io")
const path = require("path")

const app = express()
const server = http.createServer(app)
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
})

const PORT = process.env.PORT || 3000

// Serve static files
app.use(express.static("public"))
app.use(express.json())

// Game state storage
const games = new Map()
const playerSockets = new Map()

// Game class to manage individual quiz games
class QuizGame {
  constructor(gameCode, host) {
    this.gameCode = gameCode
    this.host = host
    this.players = new Map()
    this.questions = []
    this.currentQuestion = 0
    this.gameStarted = false
    this.timer = null
    this.timeLeft = 20
    this.answeredPlayers = new Set()
    this.scores = new Map()
    this.gameEnded = false
    this.createdAt = Date.now() // Add timestamp for cleanup functionality
  }

  addPlayer(playerId, playerName, socket) {
    this.players.set(playerId, {
      id: playerId,
      name: playerName,
      socket: socket,
      score: 0,
      answered: false,
    })
    this.scores.set(playerName, 0)
    this.broadcastPlayerUpdate()
  }

  removePlayer(playerId) {
    const player = this.players.get(playerId)
    if (player) {
      this.players.delete(playerId)
      this.scores.delete(player.name)
      this.broadcastPlayerUpdate()
    }
  }

  setQuestions(questions) {
    this.questions = questions
  }

  startGame() {
    this.gameStarted = true
    this.currentQuestion = 0
    this.showCurrentQuestion()
  }

  showCurrentQuestion() {
    if (this.currentQuestion >= this.questions.length) {
      this.endGame()
      return
    }

    this.answeredPlayers.clear()
    this.timeLeft = 20

    const question = this.questions[this.currentQuestion]
    const questionData = {
      questionNumber: this.currentQuestion + 1,
      totalQuestions: this.questions.length,
      question: question.question,
      answers: question.answers,
      timeLeft: this.timeLeft,
    }

    // Send to all players
    this.broadcast("question-start", questionData)
    this.startTimer()
  }

  startTimer() {
    clearInterval(this.timer)
    this.timer = setInterval(() => {
      this.timeLeft--
      this.broadcast("timer-update", { timeLeft: this.timeLeft })

      if (this.timeLeft <= 0) {
        this.endQuestion()
      }
    }, 1000)
  }

  submitAnswer(playerId, answerIndex) {
    if (this.answeredPlayers.has(playerId)) return

    const player = this.players.get(playerId)
    if (!player) return

    this.answeredPlayers.add(playerId)

    const question = this.questions[this.currentQuestion]
    const isCorrect = answerIndex === question.correct
    const timeBonus = Math.max(0, this.timeLeft)
    const points = isCorrect ? 100 + timeBonus * 5 : 0

    const currentScore = this.scores.get(player.name) || 0
    this.scores.set(player.name, currentScore + points)

    // Update the last activity timestamp
    this.createdAt = Date.now()

    // If everyone answered, end the question early
    if (this.answeredPlayers.size === this.players.size) {
      setTimeout(() => this.endQuestion(), 1000)
    }
  }

  endQuestion() {
    clearInterval(this.timer)

    const question = this.questions[this.currentQuestion]
    const leaderboard = this.getLeaderboard()

    this.broadcast("question-end", {
      correctAnswer: question.correct,
      leaderboard: leaderboard,
      isLastQuestion: this.currentQuestion >= this.questions.length - 1,
    })
  }

  nextQuestion() {
    this.currentQuestion++
    this.showCurrentQuestion()
  }

  getLeaderboard() {
    return Array.from(this.scores.entries())
      .map(([name, score]) => ({ name, score }))
      .sort((a, b) => b.score - a.score)
      .map((player, index) => ({ ...player, rank: index + 1 }))
  }

  endGame() {
    this.gameEnded = true
    const finalLeaderboard = this.getLeaderboard()
    this.broadcast("game-end", { leaderboard: finalLeaderboard })
  }

  broadcast(event, data) {
    // Send to host
    if (this.host) {
      this.host.emit(event, data)
    }

    // Send to all players
    this.players.forEach((player) => {
      player.socket.emit(event, data)
    })
  }

  broadcastPlayerUpdate() {
    const playerList = Array.from(this.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
    }))

    this.broadcast("players-update", { players: playerList })
  }
}

// Socket.io connection handling
io.on("connection", (socket) => {
  console.log("User connected:", socket.id)

  // Host creates a game
  socket.on("create-game", (data) => {
    const gameCode = generateGameCode()
    const game = new QuizGame(gameCode, socket)

    if (data.questions && data.questions.length > 0) {
      game.setQuestions(data.questions)
    }

    games.set(gameCode, game)
    playerSockets.set(socket.id, { gameCode, role: "host" })

    socket.emit("game-created", { gameCode })
    console.log(`Game created: ${gameCode}`)
  })

  // Player joins a game
  socket.on("join-game", (data) => {
    const { gameCode, playerName } = data
    const game = games.get(gameCode)

    if (!game) {
      socket.emit("join-error", { message: "Game not found" })
      return
    }

    if (game.gameStarted) {
      socket.emit("join-error", { message: "Game already started" })
      return
    }

    game.addPlayer(socket.id, playerName, socket)
    playerSockets.set(socket.id, { gameCode, role: "player", name: playerName })

    socket.emit("join-success", { gameCode, playerName })
    console.log(`${playerName} joined game ${gameCode}`)
  })

  // Host starts the game
  socket.on("start-game", () => {
    const playerInfo = playerSockets.get(socket.id)
    if (!playerInfo || playerInfo.role !== "host") return

    const game = games.get(playerInfo.gameCode)
    if (game && !game.gameStarted) {
      game.startGame()
      console.log(`Game ${playerInfo.gameCode} started`)
    }
  })

  // Player submits an answer
  socket.on("submit-answer", (data) => {
    const playerInfo = playerSockets.get(socket.id)
    if (!playerInfo) return

    const game = games.get(playerInfo.gameCode)
    if (game && game.gameStarted) {
      game.submitAnswer(socket.id, data.answerIndex)
    }
  })

  // Host requests next question
  socket.on("next-question", (data, callback) => {
    try {
      const playerInfo = playerSockets.get(socket.id)
      if (!playerInfo || playerInfo.role !== "host") {
        if (callback) callback({ error: "Not authorized as host" })
        return
      }

      const game = games.get(playerInfo.gameCode)
      if (!game) {
        if (callback) callback({ error: "Game not found" })
        return
      }

      // Update the last activity timestamp
      game.createdAt = Date.now()
      game.nextQuestion()

      // Acknowledge successful processing
      if (callback) callback({ success: true })
    } catch (error) {
      console.error("Error in next-question handler:", error)
      if (callback) callback({ error: "Server error processing next question" })
    }
  })

  // Handle disconnection
  socket.on("disconnect", () => {
    const playerInfo = playerSockets.get(socket.id)
    if (playerInfo) {
      const game = games.get(playerInfo.gameCode)
      if (game) {
        if (playerInfo.role === "host") {
          // Host disconnected - notify all players and clean up
          game.broadcast("host-disconnected")
          games.delete(playerInfo.gameCode)
        } else {
          // Player disconnected
          game.removePlayer(socket.id)
        }
      }
    }

    playerSockets.delete(socket.id)
    console.log("User disconnected:", socket.id)
  })
})

// Generate a random 6-character game code
function generateGameCode() {
  return Math.random().toString(36).substr(2, 6).toUpperCase()
}

// API endpoints
app.get("/health", (req, res) => {
  res.json({ status: "OK", games: games.size })
})

app.get("/games/:code", (req, res) => {
  const game = games.get(req.params.code.toUpperCase())
  if (game) {
    res.json({
      exists: true,
      started: game.gameStarted,
      players: game.players.size,
    })
  } else {
    res.json({ exists: false })
  }
})

server.listen(PORT, () => {
  console.log(`Quiz Server running on port ${PORT}`)
})

// Cleanup old games periodically
setInterval(() => {
  const now = Date.now()
  games.forEach((game, code) => {
    // Remove games that have been inactive for 2 hours
    if (
      game.gameEnded ||
      (game.players.size === 0 && now - game.createdAt > 7200000)
    ) {
      games.delete(code)
      console.log(`Cleaned up game: ${code}`)
    }
  })
}, 600000) // Check every 10 minutes
