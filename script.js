/*
 * 2048 cross‑platform implementation
 *
 * This script implements a fully featured version of the popular
 * 2048 puzzle game.  It supports multiple themes, vibration and
 * sound feedback, undo functionality, challenge modes with timers,
 * a daily challenge seeded from the current date, achievements,
 * statistics tracking and rudimentary ad simulation.  All data is
 * stored in localStorage so progress persists between sessions.
 */

(() => {
  /** Utility functions */
  const cloneBoard = board => board.map(row => row.slice());

  /**
   * Simple deterministic pseudo‑random generator for daily challenge.
   * Returns a number in [0,1).  The seed is derived from a string.
   */
  function seededRandom(seed) {
    let h = 0;
    for (let i = 0; i < seed.length; i++) {
      h = (h << 5) - h + seed.charCodeAt(i);
      h |= 0; // Convert to 32bit integer
    }
    return () => {
      // Robert Jenkins' 32 bit integer hash
      h = (h + 0x6D2B79F5) | 0;
      let t = Math.imul(h ^ (h >>> 15), 1 | h);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Load from localStorage with safe fallback. */
  function loadJSON(key, def) {
    try {
      const json = localStorage.getItem(key);
      return json ? JSON.parse(json) : def;
    } catch (e) {
      return def;
    }
  }

  /** Save to localStorage. */
  function saveJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      // ignore storage quota errors
    }
  }

  /**
   * A beep generator using the Web Audio API.  Generates a short
   * tone when called.  Frequency and duration are configurable.
   */
  class Beeper {
    constructor() {
      try {
        this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      } catch (e) {
        this.ctx = null;
      }
    }
    play(freq = 440, duration = 0.1) {
      if (!this.ctx) return;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.frequency.value = freq;
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start();
      gain.gain.setValueAtTime(0.2, this.ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + duration);
      osc.stop(this.ctx.currentTime + duration);
    }
  }

  /** Main application class. */
  class App {
    constructor(root) {
      this.root = root;
      // Load persistent data
      this.settings = loadJSON('rp_settings', {
        vibration: true,
        sound: true,
        music: true,
        theme: 'classic',
        boardTheme: true,
        boardSize: 4
      });
      this.stats = loadJSON('rp_stats', {
        gamesPlayed: 0,
        highestTile: 0,
        bestScore: 0,
        totalMoves: 0,
        totalTime: 0
      });
      this.highScore = loadJSON('rp_highscore', 0);
      this.savedGame = loadJSON('rp_savedgame', null);
      // Achievements state persists across sessions
      this.achievements = loadJSON('rp_achievements', { '256': false, '512': false, '1024': false, '2048': false });
      // UI state
      this.screen = 'home';
      // Game state (populated when starting a game)
      this.board = [];
      this.score = 0;
      this.undoStack = [];
      this.undoRemaining = 3;
      this.gameOver = false;
      this.timerId = null;
      this.timeRemaining = 0;
      this.challengeMode = false;
      this.challengeDuration = 0;
      this.startTime = null;
      this.beeper = new Beeper();
      // Track elapsed time for the current game.  gameStartTime holds
      // a timestamp and elapsedInterval updates the on‑screen clock.
      this.gameStartTime = null;
      this.elapsedInterval = null;
      this.elapsedTime = 0;
      // Listen for keyboard events globally
      document.addEventListener('keydown', (e) => this.handleKey(e));
      // Touch gestures for mobile
      this.touchStart = null;
      document.addEventListener('touchstart', (e) => {
        if (this.screen !== 'game') return;
        this.touchStart = e.touches[0];
      });
      document.addEventListener('touchend', (e) => {
        if (this.screen !== 'game' || !this.touchStart) return;
        const dx = e.changedTouches[0].clientX - this.touchStart.clientX;
        const dy = e.changedTouches[0].clientY - this.touchStart.clientY;
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);
        if (Math.max(absDx, absDy) > 30) {
          if (absDx > absDy) {
            this.move(dx > 0 ? 'right' : 'left');
          } else {
            this.move(dy > 0 ? 'down' : 'up');
          }
        }
        this.touchStart = null;
      });
      this.render();
    }

    /** Persist current board state so resume works on next launch. */
    saveGame() {
      // Persist the elapsed time in seconds so we can restore the clock on resume
      const elapsedSec = this.gameStartTime ? Math.floor((Date.now() - this.gameStartTime) / 1000) : 0;
      saveJSON('rp_savedgame', {
        board: this.board,
        score: this.score,
        undoStack: this.undoStack,
        undoRemaining: this.undoRemaining,
        challengeMode: this.challengeMode,
        timeRemaining: this.timeRemaining,
        challengeDuration: this.challengeDuration,
        stats: this.stats,
        achievements: this.achievements,
        elapsedTime: elapsedSec
      });
      // Save highscore separately
      saveJSON('rp_highscore', this.highScore);
      saveJSON('rp_stats', this.stats);
      saveJSON('rp_achievements', this.achievements);
    }

    /** Resets the saved game (used after finishing). */
    clearSavedGame() {
      localStorage.removeItem('rp_savedgame');
      this.savedGame = null;
    }

    /** Clear all data (settings, stats, saved game) */
    resetAll() {
      localStorage.removeItem('rp_settings');
      localStorage.removeItem('rp_stats');
      localStorage.removeItem('rp_savedgame');
      localStorage.removeItem('rp_highscore');
      localStorage.removeItem('rp_achievements');
      // Reload to apply defaults
      location.reload();
    }

    /** Apply the selected theme to the body element. */
    applyTheme() {
      document.body.classList.remove('dark-theme', 'rainbow-theme');
      if (this.settings.theme === 'dark') document.body.classList.add('dark-theme');
      if (this.settings.theme === 'rainbow') document.body.classList.add('rainbow-theme');
      if (this.settings.boardTheme) document.body.classList.add('board-theme'); else document.body.classList.remove('board-theme');
    }

    /** Render the current screen. */
    render() {
      this.applyTheme();
      // Clear root
      this.root.innerHTML = '';
      if (this.screen === 'home') {
        this.renderHome();
      } else if (this.screen === 'settings') {
        this.renderSettings();
      } else if (this.screen === 'game') {
        this.renderGame();
      } else if (this.screen === 'challengePicker') {
        this.renderChallengePicker();
      } else if (this.screen === 'daily') {
        this.renderDaily();
      }
    }

    /** Home screen with start/resume options. */
    renderHome() {
      const container = document.createElement('div');
      container.className = 'screen';
      const branding = document.createElement('div');
      branding.className = 'branding';
      branding.textContent = '2048';
      const subtitle = document.createElement('div');
      subtitle.className = 'subtitle';
      subtitle.textContent = 'Powered by RetroPlay Studios';
      container.appendChild(branding);
      container.appendChild(subtitle);
      // Resume button is enabled only if a saved game exists
      const resumeBtn = document.createElement('button');
      resumeBtn.className = 'btn';
      resumeBtn.textContent = 'Resume';
      resumeBtn.disabled = !this.savedGame;
      resumeBtn.onclick = () => {
        this.loadSavedGame();
        this.screen = 'game';
        this.render();
      };
      // New game button
      const newBtn = document.createElement('button');
      newBtn.className = 'btn';
      newBtn.textContent = 'New Game';
      newBtn.onclick = () => {
        this.startGame();
      };
      // Challenge button
      const challengeBtn = document.createElement('button');
      challengeBtn.className = 'btn';
      challengeBtn.textContent = 'Challenge Yourself';
      challengeBtn.onclick = () => {
        this.screen = 'challengePicker';
        this.render();
      };
      // Daily challenge button
      const dailyBtn = document.createElement('button');
      dailyBtn.className = 'btn';
      dailyBtn.textContent = 'Daily Challenge';
      dailyBtn.onclick = () => {
        this.startDailyChallenge();
      };
      // Settings button
      const settingsBtn = document.createElement('button');
      settingsBtn.className = 'btn';
      settingsBtn.textContent = 'Settings';
      settingsBtn.onclick = () => {
        this.screen = 'settings';
        this.render();
      };
      // Exit button – closes window on desktop; on mobile we just hide app
      const exitBtn = document.createElement('button');
      exitBtn.className = 'btn';
      exitBtn.textContent = 'Exit';
      exitBtn.onclick = () => {
        // simple behaviour: navigate to blank page
        this.saveGame();
        window.location.href = 'about:blank';
      };
      container.appendChild(resumeBtn);
      container.appendChild(newBtn);
      container.appendChild(challengeBtn);
      container.appendChild(dailyBtn);
      container.appendChild(settingsBtn);
      container.appendChild(exitBtn);
      // stats preview
      const statsDiv = document.createElement('div');
      statsDiv.className = 'stats';
      statsDiv.innerHTML = `<strong>High Score:</strong> ${this.highScore}<br>` +
        `<strong>Games played:</strong> ${this.stats.gamesPlayed}<br>`;
      container.appendChild(statsDiv);
      this.root.appendChild(container);
    }

    /** Presents a simple picker to choose challenge duration. */
    renderChallengePicker() {
      const container = document.createElement('div');
      container.className = 'screen';
      const title = document.createElement('div');
      title.className = 'branding';
      title.textContent = 'Challenge Mode';
      container.appendChild(title);
      const info = document.createElement('div');
      info.className = 'subtitle';
      info.textContent = 'Choose your timer (minutes)';
      container.appendChild(info);
      // default options: 1, 3, 5, 10
      [1, 3, 5, 10].forEach(min => {
        const btn = document.createElement('button');
        btn.className = 'btn';
        btn.textContent = `${min} minute${min > 1 ? 's' : ''}`;
        btn.onclick = () => {
          this.startGame(min * 60);
        };
        container.appendChild(btn);
      });
      const customDiv = document.createElement('div');
      customDiv.style.marginTop = '0.5rem';
      const customInput = document.createElement('input');
      customInput.type = 'number';
      customInput.min = '1';
      customInput.max = '60';
      customInput.placeholder = 'Custom minutes';
      customInput.style.width = '60%';
      customInput.style.padding = '0.5rem';
      customInput.style.marginBottom = '0.5rem';
      const customBtn = document.createElement('button');
      customBtn.className = 'btn';
      customBtn.textContent = 'Start';
      customBtn.onclick = () => {
        const val = parseInt(customInput.value, 10);
        if (!isNaN(val) && val > 0) {
          this.startGame(val * 60);
        }
      };
      customDiv.appendChild(customInput);
      customDiv.appendChild(customBtn);
      container.appendChild(customDiv);
      const backBtn = document.createElement('button');
      backBtn.className = 'btn';
      backBtn.textContent = 'Back';
      backBtn.onclick = () => {
        this.screen = 'home';
        this.render();
      };
      container.appendChild(backBtn);
      this.root.appendChild(container);
    }

    /** Renders the settings screen with toggles and theme choices. */
    renderSettings() {
      const container = document.createElement('div');
      container.className = 'screen';
      const title = document.createElement('div');
      title.className = 'branding';
      title.textContent = 'Settings';
      container.appendChild(title);
      // Toggle helper
      const addToggle = (label, key) => {
        const row = document.createElement('div');
        row.className = 'toggle';
        const span = document.createElement('span');
        span.textContent = label;
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = !!this.settings[key];
        input.onchange = () => {
          this.settings[key] = input.checked;
          saveJSON('rp_settings', this.settings);
          this.applyTheme();
        };
        row.appendChild(span);
        row.appendChild(input);
        container.appendChild(row);
      };
      addToggle('Vibration', 'vibration');
      addToggle('Sound Effects', 'sound');
      addToggle('Background Music', 'music');
      addToggle('Board Pattern', 'boardTheme');
      // Theme selector
      const themeRow = document.createElement('div');
      themeRow.className = 'toggle';
      const themeLabel = document.createElement('span');
      themeLabel.textContent = 'Colour Theme';
      const themeSelect = document.createElement('select');
      ['classic', 'dark', 'rainbow'].forEach(opt => {
        const option = document.createElement('option');
        option.value = opt;
        option.textContent = opt.charAt(0).toUpperCase() + opt.slice(1);
        if (this.settings.theme === opt) option.selected = true;
        themeSelect.appendChild(option);
      });
      themeSelect.onchange = () => {
        this.settings.theme = themeSelect.value;
        saveJSON('rp_settings', this.settings);
        this.applyTheme();
      };
      themeRow.appendChild(themeLabel);
      themeRow.appendChild(themeSelect);
      container.appendChild(themeRow);
      // Stats display
      const stats = document.createElement('div');
      stats.className = 'stats';
      stats.innerHTML = `<strong>Games played:</strong> ${this.stats.gamesPlayed}<br>` +
        `<strong>Best score:</strong> ${this.stats.bestScore}<br>` +
        `<strong>Highest tile:</strong> ${this.stats.highestTile}<br>`;
      container.appendChild(stats);
      // Reset data button
      const resetBtn = document.createElement('button');
      resetBtn.className = 'btn';
      resetBtn.textContent = 'Reset All Data';
      resetBtn.onclick = () => {
        if (confirm('This will clear all saved games, stats and settings. Continue?')) {
          this.resetAll();
        }
      };
      container.appendChild(resetBtn);
      // Back button
      const backBtn = document.createElement('button');
      backBtn.className = 'btn';
      backBtn.textContent = 'Back';
      backBtn.onclick = () => {
        this.screen = 'home';
        this.render();
      };
      container.appendChild(backBtn);
      this.root.appendChild(container);
    }

    /** Load saved game state into current instance. */
    loadSavedGame() {
      if (!this.savedGame) return;
      this.board = cloneBoard(this.savedGame.board);
      this.score = this.savedGame.score;
      this.undoStack = this.savedGame.undoStack || [];
      this.undoRemaining = this.savedGame.undoRemaining ?? 3;
      this.challengeMode = this.savedGame.challengeMode;
      this.timeRemaining = this.savedGame.timeRemaining;
      this.challengeDuration = this.savedGame.challengeDuration;
      this.stats = this.savedGame.stats || this.stats;
      this.achievements = this.savedGame.achievements || this.achievements;
      this.gameOver = false;
      // Restore elapsed time and start the timer
      const elapsed = this.savedGame.elapsedTime || 0;
      this.gameStartTime = Date.now() - elapsed * 1000;
      this.startElapsedTimer();
      // Start timer if in challenge mode
      if (this.challengeMode) {
        this.startTime = Date.now();
        this.startTimer();
      }
    }

    /** Starts a new game.  If durationSeconds is provided a challenge mode is started. */
    startGame(durationSeconds) {
      this.board = [];
      const size = this.settings.boardSize || 4;
      for (let i = 0; i < size; i++) {
        this.board[i] = new Array(size).fill(0);
      }
      this.score = 0;
      this.undoStack = [];
      this.undoRemaining = 3;
      this.gameOver = false;
      this.challengeMode = typeof durationSeconds === 'number';
      if (this.challengeMode) {
        this.challengeDuration = durationSeconds;
        this.timeRemaining = durationSeconds;
        this.startTime = Date.now();
        this.startTimer();
      } else {
        this.challengeDuration = 0;
        this.timeRemaining = 0;
        this.stopTimer();
      }
      this.stats.gamesPlayed++;
      this.spawnTile();
      this.spawnTile();
      this.screen = 'game';
      // Start elapsed time tracking
      this.gameStartTime = Date.now();
      this.startElapsedTimer();
      this.saveGame();
      this.render();
    }

    /** Starts a daily challenge by seeding the PRNG with today’s date. */
    startDailyChallenge() {
      const today = new Date().toISOString().slice(0, 10);
      const rand = seededRandom(today);
      const size = this.settings.boardSize || 4;
      this.board = [];
      for (let i = 0; i < size; i++) {
        this.board[i] = new Array(size).fill(0);
      }
      this.score = 0;
      this.undoStack = [];
      this.undoRemaining = 3;
      this.challengeMode = false;
      // Spawn two random tiles using seeded random
      for (let i = 0; i < 2; i++) {
        const empty = [];
        for (let r = 0; r < size; r++) {
          for (let c = 0; c < size; c++) {
            if (this.board[r][c] === 0) empty.push([r, c]);
          }
        }
        if (empty.length) {
          const idx = Math.floor(rand() * empty.length);
          const [r, c] = empty[idx];
          this.board[r][c] = rand() < 0.9 ? 2 : 4;
        }
      }
      // Reset elapsed time and start clock
      this.gameStartTime = Date.now();
      this.startElapsedTimer();
      this.screen = 'game';
      this.render();
    }

    /** Timer logic for challenge mode; updates every 0.1 second. */
    startTimer() {
      this.stopTimer();
      this.timerId = setInterval(() => {
        const elapsed = (Date.now() - this.startTime) / 1000;
        this.timeRemaining = Math.max(0, this.challengeDuration - elapsed);
        if (this.timeRemaining <= 0) {
          this.timeRemaining = 0;
          this.stopTimer();
          this.endGame('Time\'s up!');
        }
        this.updateTimerBar();
      }, 100);
    }
    stopTimer() {
      if (this.timerId) clearInterval(this.timerId);
      this.timerId = null;
    }
    /** Updates the timer bar width based on remaining time. */
    updateTimerBar() {
      const bar = document.querySelector('.timer-bar > div');
      if (bar) {
        const percent = this.challengeDuration ? (this.timeRemaining / this.challengeDuration) * 100 : 0;
        bar.style.width = percent + '%';
      }
      const timeSpan = document.getElementById('time-remaining');
      if (timeSpan) {
        const t = Math.ceil(this.timeRemaining);
        const min = Math.floor(t / 60);
        const sec = t % 60;
        timeSpan.textContent = `${min}:${sec.toString().padStart(2, '0')}`;
      }
    }

    /** Starts the elapsed time clock for the current game. */
    startElapsedTimer() {
      this.stopElapsedTimer();
      // Initialise elapsedTime and update immediately
      this.updateElapsedTime();
      this.elapsedInterval = setInterval(() => {
        this.updateElapsedTime();
      }, 1000);
    }

    /** Stops the elapsed time interval. */
    stopElapsedTimer() {
      if (this.elapsedInterval) clearInterval(this.elapsedInterval);
      this.elapsedInterval = null;
    }

    /** Updates the elapsed time display based on gameStartTime. */
    updateElapsedTime() {
      if (!this.gameStartTime) return;
      const elapsed = Math.floor((Date.now() - this.gameStartTime) / 1000);
      this.elapsedTime = elapsed;
      const span = document.getElementById('time-spent');
      if (span) {
        const min = Math.floor(elapsed / 60);
        const sec = elapsed % 60;
        span.textContent = `${min}:${sec.toString().padStart(2, '0')}`;
      }
    }

    /** Spawns a new tile at a random empty position. */
    spawnTile() {
      const empty = [];
      const size = this.board.length;
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (this.board[r][c] === 0) empty.push([r, c]);
        }
      }
      if (empty.length === 0) return false;
      const [r, c] = empty[Math.floor(Math.random() * empty.length)];
      this.board[r][c] = Math.random() < 0.9 ? 2 : 4;
      return true;
    }

    /** Handle key presses for arrow keys and ESC/backspace for home. */
    handleKey(e) {
      if (this.screen !== 'game') return;
      if (e.key === 'ArrowUp' || e.key === 'w') {
        e.preventDefault(); this.move('up');
      } else if (e.key === 'ArrowDown' || e.key === 's') {
        e.preventDefault(); this.move('down');
      } else if (e.key === 'ArrowLeft' || e.key === 'a') {
        e.preventDefault(); this.move('left');
      } else if (e.key === 'ArrowRight' || e.key === 'd') {
        e.preventDefault(); this.move('right');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        // open confirmation to exit to home
        this.showConfirm('Return to Home?', () => {
          this.saveGame();
          this.screen = 'home';
          this.render();
        });
      }
    }

    /** Moves the board in the specified direction. */
    move(dir) {
      if (this.gameOver) return;
      const size = this.board.length;
      const prevBoard = cloneBoard(this.board);
      const prevScore = this.score;
      // record state for undo
      this.undoStack.push({ board: cloneBoard(this.board), score: this.score });
      if (this.undoStack.length > 10) this.undoStack.shift();
      let moved = false;
      if (dir === 'left' || dir === 'right') {
        for (let r = 0; r < size; r++) {
          const row = this.board[r].slice();
          const newRow = this.mergeLine(dir === 'left' ? row : row.reverse());
          const finalRow = dir === 'left' ? newRow : newRow.reverse();
          if (!finalRow.every((v, i) => v === this.board[r][i])) moved = true;
          this.board[r] = finalRow;
        }
      } else {
        // transpose, process as rows, then transpose back
        for (let c = 0; c < size; c++) {
          const col = [];
          for (let r = 0; r < size; r++) col.push(this.board[r][c]);
          const newCol = this.mergeLine(dir === 'up' ? col : col.reverse());
          const finalCol = dir === 'up' ? newCol : newCol.reverse();
          for (let r = 0; r < size; r++) {
            if (this.board[r][c] !== finalCol[r]) moved = true;
            this.board[r][c] = finalCol[r];
          }
        }
      }
      if (moved) {
        this.spawnTile();
        this.updateStatsAfterMove(prevBoard);
        this.checkAchievements();
        if (this.settings.vibration && navigator.vibrate) navigator.vibrate(10);
        if (this.settings.sound) this.beeper.play(520, 0.05);
        this.saveGame();
      } else {
        // Undo stack entry was unnecessary
        this.undoStack.pop();
      }
      // Check for win (tile 2048)
      if (!this.gameOver && this.hasTile(2048)) {
        this.endGame('Congratulations! You won!');
      }
      // Check for game over
      if (!this.gameOver && !this.canMove()) {
        this.endGame('No more moves!');
      }
      this.renderBoard(prevBoard);
    }

    /** Merges a single line (row or column) and returns new array. */
    mergeLine(line) {
      // remove zeros
      const nonzero = line.filter(v => v !== 0);
      const merged = [];
      let i = 0;
      while (i < nonzero.length) {
        if (i + 1 < nonzero.length && nonzero[i] === nonzero[i + 1]) {
          const newVal = nonzero[i] * 2;
          merged.push(newVal);
          this.score += newVal;
          i += 2;
        } else {
          merged.push(nonzero[i]);
          i += 1;
        }
      }
      while (merged.length < line.length) merged.push(0);
      return merged;
    }

    /** Update stats after each move: track moves, update highscore, check highest tile. */
    updateStatsAfterMove(prevBoard) {
      this.stats.totalMoves++;
      if (this.score > this.highScore) {
        this.highScore = this.score;
      }
      // update highest tile
      this.board.flat().forEach(v => {
        if (v > this.stats.highestTile) this.stats.highestTile = v;
      });
      saveJSON('rp_highscore', this.highScore);
      saveJSON('rp_stats', this.stats);
    }

    /** Check if tile exists on board. */
    hasTile(value) {
      return this.board.some(row => row.includes(value));
    }

    /** Determine if any moves are available. */
    canMove() {
      const size = this.board.length;
      // empty space
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (this.board[r][c] === 0) return true;
        }
      }
      // adjacent merge
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          const v = this.board[r][c];
          if (r + 1 < size && this.board[r + 1][c] === v) return true;
          if (c + 1 < size && this.board[r][c + 1] === v) return true;
        }
      }
      return false;
    }

    /** Apply achievements when hitting certain tile values. */
    checkAchievements() {
      const thresholds = [256, 512, 1024, 2048];
      thresholds.forEach(t => {
        if (!this.achievements[t] && this.hasTile(t)) {
          this.achievements[t] = true;
          this.showToast(`Achievement unlocked: ${t}`);
        }
      });
      saveJSON('rp_achievements', this.achievements);
    }

    /** Render the game screen including scoreboard, board and controls. */
    renderGame() {
      const container = document.createElement('div');
      container.className = 'screen game-container';
      // Header with title, phrase and elapsed time
      const header = document.createElement('div');
      header.className = 'game-header';
      const title = document.createElement('div');
      title.className = 'branding';
      title.textContent = '2048';
      const tagline = document.createElement('div');
      tagline.className = 'subtitle';
      tagline.textContent = 'Join the numbers and get to the 2048 tile!';
      const timeDiv = document.createElement('div');
      timeDiv.className = 'subtitle';
      timeDiv.innerHTML = `Time: <span id="time-spent">0:00</span>`;
      header.appendChild(title);
      header.appendChild(tagline);
      header.appendChild(timeDiv);
      container.appendChild(header);
      // scores row
      const scores = document.createElement('div');
      scores.className = 'scores';
      const scoreBox = document.createElement('div');
      scoreBox.className = 'score-box';
      scoreBox.innerHTML = `Score<br><span id="score-val">${this.score}</span>`;
      const highBox = document.createElement('div');
      highBox.className = 'score-box';
      highBox.innerHTML = `High<br><span id="high-val">${this.highScore}</span>`;
      scores.appendChild(scoreBox);
      scores.appendChild(highBox);
      container.appendChild(scores);
      // timer bar if challenge
      if (this.challengeMode) {
        const timeRow = document.createElement('div');
        timeRow.className = 'scores';
        const timerBox = document.createElement('div');
        timerBox.className = 'score-box';
        timerBox.innerHTML = `Time<br><span id="time-remaining">0:00</span>`;
        timeRow.appendChild(timerBox);
        container.appendChild(timeRow);
        const bar = document.createElement('div');
        bar.className = 'timer-bar';
        const innerBar = document.createElement('div');
        bar.appendChild(innerBar);
        container.appendChild(bar);
        // update timer display immediately
        this.updateTimerBar();
      }
      // board
      const boardDiv = document.createElement('div');
      boardDiv.className = 'board';
      container.appendChild(boardDiv);
      // controls
      const controls = document.createElement('div');
      controls.className = 'scores';
      const homeBtn = document.createElement('button');
      homeBtn.className = 'btn';
      homeBtn.textContent = 'Home';
      homeBtn.onclick = () => {
        this.saveGame();
        this.screen = 'home';
        this.render();
      };
      const undoBtn = document.createElement('button');
      undoBtn.className = 'btn';
      undoBtn.textContent = `Undo (${this.undoRemaining})`;
      undoBtn.disabled = this.undoRemaining === 0;
      undoBtn.onclick = () => {
        this.undo();
      };
      controls.appendChild(homeBtn);
      controls.appendChild(undoBtn);
      container.appendChild(controls);
      // Achievements panel
      const achPanel = document.createElement('div');
      achPanel.className = 'achievements';
      Object.keys(this.achievements).forEach(key => {
        if (this.achievements[key]) {
          const a = document.createElement('div');
          a.className = 'achievement';
          a.textContent = `${key}`;
          achPanel.appendChild(a);
        }
      });
      container.appendChild(achPanel);
      // banner ad placeholder
      const banner = document.createElement('div');
      banner.style.width = '100%';
      banner.style.padding = '0.4rem';
      banner.style.marginTop = '0.5rem';
      banner.style.backgroundColor = '#d8d2c5';
      banner.style.color = '#776e65';
      banner.style.fontSize = '0.8rem';
      banner.textContent = 'Advertisement';
      container.appendChild(banner);
      this.root.appendChild(container);
      // Render board tiles
      this.renderBoard();
    }

    /** Render board tiles with animations by diffing with previous board (if provided). */
    renderBoard(prevBoard = null) {
      const boardDiv = document.querySelector('.board');
      if (!boardDiv) return;
      // Clear existing content
      boardDiv.innerHTML = '';
      const size = this.board.length;
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          const value = this.board[r][c];
          // Create wrapper for every cell to ensure grid alignment
          const wrapper = document.createElement('div');
          wrapper.className = 'cell-wrapper';
          // If there is a tile value, create the tile element
          if (value !== 0) {
            const tile = document.createElement('div');
            tile.className = 'tile';
            tile.textContent = value;
            // Adjust font size based on number of digits to prevent the board from
            // resizing on larger values.  Larger values get progressively
            // smaller fonts.
            const digits = value.toString().length;
            if (digits >= 4) {
              tile.style.fontSize = '1.2rem';
            } else if (digits === 3) {
              tile.style.fontSize = '1.5rem';
            } else {
              tile.style.fontSize = '2rem';
            }
            // assign colour based on value.  Custom properties on the body (via theme
            // classes) override those on :root, so read from body first.
            const colourVar = `--tile-${value}-colour`;
            let bg = getComputedStyle(document.body).getPropertyValue(colourVar);
            if (!bg || !bg.trim()) {
              bg = getComputedStyle(document.body).getPropertyValue('--tile-super-colour');
            }
            tile.style.backgroundColor = bg;
            // Choose text colour based on tile value using the current theme variables
            const textDark = getComputedStyle(document.body).getPropertyValue('--text-dark');
            const textLight = getComputedStyle(document.body).getPropertyValue('--text-light');
            tile.style.color = value <= 4 ? textDark : textLight;
            // compute classes for animation
            if (prevBoard) {
              const prevVal = prevBoard[r][c];
              if (prevVal === 0 && value > 0) {
                tile.classList.add('new');
              } else if (prevVal && value > prevVal) {
                tile.classList.add('merge');
              }
            }
            wrapper.appendChild(tile);
          }
          boardDiv.appendChild(wrapper);
        }
      }
      // update dynamic values
      const scoreVal = document.getElementById('score-val');
      if (scoreVal) scoreVal.textContent = this.score;
      const highVal = document.getElementById('high-val');
      if (highVal) highVal.textContent = this.highScore;
      // nothing else to update here; Undo button text is updated when re-rendering
    }

    /** Undo last move if available. */
    undo() {
      if (this.undoRemaining > 0 && this.undoStack.length) {
        const last = this.undoStack.pop();
        this.board = cloneBoard(last.board);
        this.score = last.score;
        this.undoRemaining--;
        this.render();
        this.saveGame();
      }
    }

    /** Shows a toast message for achievements or other notifications. */
    showToast(message) {
      const div = document.createElement('div');
      div.textContent = message;
      div.style.position = 'fixed';
      div.style.bottom = '20px';
      div.style.left = '50%';
      div.style.transform = 'translateX(-50%)';
      div.style.backgroundColor = 'rgba(0,0,0,0.7)';
      div.style.color = '#fff';
      div.style.padding = '0.5rem 1rem';
      div.style.borderRadius = '4px';
      div.style.zIndex = '1000';
      div.style.fontSize = '0.8rem';
      document.body.appendChild(div);
      setTimeout(() => div.remove(), 2000);
    }

    /** Show confirm modal with callback on confirm. */
    showConfirm(message, onConfirm) {
      const overlay = document.createElement('div');
      overlay.className = 'overlay';
      const modal = document.createElement('div');
      modal.className = 'modal';
      const heading = document.createElement('h2');
      heading.textContent = message;
      modal.appendChild(heading);
      const row = document.createElement('div');
      row.style.display = 'flex';
      row.style.justifyContent = 'space-around';
      row.style.marginTop = '1rem';
      const yesBtn = document.createElement('button');
      yesBtn.className = 'btn';
      yesBtn.textContent = 'Yes';
      yesBtn.onclick = () => {
        document.body.removeChild(overlay);
        if (onConfirm) onConfirm();
      };
      const noBtn = document.createElement('button');
      noBtn.className = 'btn';
      noBtn.textContent = 'No';
      noBtn.onclick = () => {
        document.body.removeChild(overlay);
      };
      row.appendChild(yesBtn);
      row.appendChild(noBtn);
      modal.appendChild(row);
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
    }

    /** Ends the game and shows a result message. Offers rewarded ad if no undo left. */
    endGame(message) {
      this.gameOver = true;
      // Clear saved game as we can't resume
      this.clearSavedGame();
      this.stopTimer();
      this.stopElapsedTimer();
      // Update stats
      this.stats.bestScore = Math.max(this.stats.bestScore, this.score);
      this.stats.totalTime += this.challengeMode ? (this.challengeDuration - this.timeRemaining) : 0;
      saveJSON('rp_stats', this.stats);
      this.showEndOverlay(message);
    }

    /** Show overlay at end with optional rewarded ad. */
    showEndOverlay(message) {
      const overlay = document.createElement('div');
      overlay.className = 'overlay';
      const modal = document.createElement('div');
      modal.className = 'modal';
      const h2 = document.createElement('h2');
      h2.textContent = message;
      modal.appendChild(h2);
      const scoreP = document.createElement('p');
      scoreP.textContent = `Final score: ${this.score}`;
      modal.appendChild(scoreP);
      // Offer rewarded ad if undo is exhausted and there are no moves
      if (this.undoRemaining === 0 && !this.canMove()) {
        const rewardBtn = document.createElement('button');
        rewardBtn.className = 'btn';
        rewardBtn.textContent = 'Watch Ad for Undo';
        rewardBtn.onclick = () => {
          document.body.removeChild(overlay);
          this.simulateAd();
        };
        modal.appendChild(rewardBtn);
      }
      const closeBtn = document.createElement('button');
      closeBtn.className = 'btn';
      closeBtn.textContent = 'Return Home';
      closeBtn.onclick = () => {
        document.body.removeChild(overlay);
        this.screen = 'home';
        this.render();
      };
      modal.appendChild(closeBtn);
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
    }

    /** Simulates a rewarded ad by showing a countdown. */
    simulateAd() {
      const overlay = document.createElement('div');
      overlay.className = 'overlay';
      const modal = document.createElement('div');
      modal.className = 'modal';
      const h2 = document.createElement('h2');
      h2.textContent = 'Advertisement';
      modal.appendChild(h2);
      const p = document.createElement('p');
      let countdown = 5;
      p.textContent = `Ad ends in ${countdown}...`;
      modal.appendChild(p);
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
      const id = setInterval(() => {
        countdown--;
        if (countdown > 0) {
          p.textContent = `Ad ends in ${countdown}...`;
        } else {
          clearInterval(id);
          document.body.removeChild(overlay);
          // Reward: restore one undo
          this.undoRemaining = 1;
          this.gameOver = false;
          this.render();
        }
      }, 1000);
    }
  }

  // Boot the app
  document.addEventListener('DOMContentLoaded', () => {
    const root = document.getElementById('app');
    new App(root);
  });
})();