const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const querystring = require("querystring");
const https = require("https");

// Path to the database file
const DATA_FILE = path.join(__dirname, "data.json");

// In‑memory session store. A real application would use a database or cache.
const sessions = {};

// A static list of Open Trivia DB categories. This list is used to render
// a selection dropdown when importing questions from the external API. See
// https://opentdb.com/api_category.php for the full list.
const TRIVIA_CATEGORIES = [
  { id: 9, name: "General Knowledge" },
  { id: 10, name: "Entertainment: Books" },
  { id: 11, name: "Entertainment: Film" },
  { id: 12, name: "Entertainment: Music" },
  { id: 13, name: "Entertainment: Musicals & Theatres" },
  { id: 14, name: "Entertainment: Television" },
  { id: 15, name: "Entertainment: Video Games" },
  { id: 16, name: "Entertainment: Board Games" },
  { id: 17, name: "Science & Nature" },
  { id: 18, name: "Science: Computers" },
  { id: 19, name: "Science: Mathematics" },
  { id: 20, name: "Mythology" },
  { id: 21, name: "Sports" },
  { id: 22, name: "Geography" },
  { id: 23, name: "History" },
  { id: 24, name: "Politics" },
  { id: 25, name: "Art" },
  { id: 26, name: "Celebrities" },
  { id: 27, name: "Animals" },
  { id: 28, name: "Vehicles" },
  { id: 29, name: "Entertainment: Comics" },
  { id: 30, name: "Science: Gadgets" },
  { id: 31, name: "Entertainment: Japanese Anime & Manga" },
  { id: 32, name: "Entertainment: Cartoon & Animations" },
];

/**
 * Decode a limited set of HTML entities returned by the Open Trivia DB API. The
 * API returns questions and answers encoded with HTML character references.
 * This function handles the most common entities; additional cases can be
 * added as needed. For production use consider a full HTML entity decoder.
 *
 * @param {string} str
 * @returns {string}
 */
function decodeHtml(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'");
}

/**
 * Shuffle an array in place using the Fisher-Yates algorithm. This helper is
 * used to randomize the order of options for imported questions so the
 * correct answer isn't always the first element.
 *
 * @param {Array} array
 */
function shuffleArray(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
}

/**
 * Fetch trivia questions from the Open Trivia DB API. Returns a promise
 * resolving to an array of objects containing a decoded question, a list
 * of options in random order, and the index (1-based) of the correct answer.
 *
 * @param {number} amount
 * @param {number|string|undefined} category
 * @param {string|undefined} difficulty
 */
function fetchTriviaQuestions(amount, category, difficulty) {
  return new Promise((resolve, reject) => {
    let url = `https://opentdb.com/api.php?amount=${amount}&type=multiple`;
    if (category) {
      url += `&category=${category}`;
    }
    if (difficulty) {
      url += `&difficulty=${difficulty}`;
    }
    https
      .get(url, (resp) => {
        let data = "";
        resp.on("data", (chunk) => {
          data += chunk;
        });
        resp.on("end", () => {
          try {
            const json = JSON.parse(data);
            if (json.response_code !== 0) {
              return resolve([]);
            }
            const questions = json.results.map((item) => {
              const question = decodeHtml(item.question);
              const correct = decodeHtml(item.correct_answer);
              const incorrect = item.incorrect_answers.map((ans) =>
                decodeHtml(ans),
              );
              const options = [correct, ...incorrect];
              shuffleArray(options);
              const correctIndex =
                options.findIndex((opt) => opt === correct) + 1;
              return { question, options, correct: correctIndex };
            });
            resolve(questions);
          } catch (e) {
            reject(e);
          }
        });
      })
      .on("error", (err) => {
        reject(err);
      });
  });
}

/**
 * Read and parse the JSON data file. If it doesn't exist, return a default
 * structure. This helper centralizes reading from disk so the rest of the
 * code can work with in‑memory objects.
 */
function readData() {
  if (!fs.existsSync(DATA_FILE)) {
    return { admins: [], students: [], tests: [], results: [] };
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    return JSON.parse(raw || "{}");
  } catch (err) {
    console.error("Failed to read data:", err);
    return { admins: [], students: [], tests: [], results: [] };
  }
}

/**
 * Persist the given data object back to disk. Writes synchronously to
 * guarantee that subsequent reads see the updated content.
 *
 * @param {Object} data
 */
function writeData(data) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), "utf8");
  } catch (err) {
    console.error("Failed to write data:", err);
  }
}

/**
 * Compute a SHA256 hash for a plaintext password. Storing hashed values
 * mitigates basic credential leaks. A production system should use a proper
 * password hashing algorithm like bcrypt with a per‑user salt; however,
 * bcrypt requires native extensions and cannot be installed in this
 * environment, so SHA256 is used as a compromise.
 *
 * @param {string} password
 */
function hashPassword(password) {
  return crypto.createHash("sha256").update(password).digest("hex");
}

/**
 * Generate a random session token. Sessions are stored in memory and
 * identified by this opaque token, which is sent back to the browser via
 * cookies. Tokens are generated using cryptographically secure random bytes.
 */
function generateSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

/**
 * Extract the session token from the request's Cookie header, if present.
 * Returns the corresponding session object from the in‑memory session store,
 * or undefined if no session exists.
 *
 * @param {http.IncomingMessage} req
 */
function getSession(req) {
  const cookieHeader = req.headers.cookie || "";
  const cookies = {};
  cookieHeader.split(";").forEach((part) => {
    const [key, value] = part.trim().split("=");
    if (key && value) {
      cookies[key] = decodeURIComponent(value);
    }
  });
  if (cookies.session && sessions[cookies.session]) {
    return sessions[cookies.session];
  }
  return undefined;
}

/**
 * Send a basic HTTP response with the given status code, headers and body.
 * Ensures the headers are written before ending the response.
 *
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {Object.<string,string>} headers
 * @param {string} body
 */
function sendResponse(res, statusCode, headers, body) {
  res.writeHead(statusCode, headers);
  res.end(body);
}

/**
 * Read the contents of a template file from the templates directory. Throws
 * synchronously if the file does not exist. Template variables are denoted
 * using double curly braces (e.g. {{title}}). Variables not provided in
 * the `variables` argument will be replaced with an empty string.
 *
 * @param {string} templateName
 * @param {Object.<string,string>} variables
 */
function renderTemplate(templateName, variables) {
  const filePath = path.join(__dirname, "templates", templateName);
  const template = fs.readFileSync(filePath, "utf8");
  let rendered = template;
  Object.keys(variables || {}).forEach((key) => {
    const regex = new RegExp("{{\s*" + key + "\s*}}", "g");
    rendered = rendered.replace(regex, variables[key]);
  });
  // replace any unreplaced placeholders with an empty string
  rendered = rendered.replace(/{{\s*[^}]+\s*}}/g, "");
  return rendered;
}

/**
 * Create a full HTML page from a body fragment. Uses the layout template
 * internally to provide a consistent look and feel across all pages. Supply
 * optional `nav` markup to render a navigation bar and `extraHead` markup
 * to inject scripts or styles into the document head.
 *
 * @param {string} title
 * @param {string} body
 * @param {string} nav
 * @param {string} extraHead
 */
function buildPage(title, body, nav = "", extraHead = "") {
  return renderTemplate("layout.html", {
    title,
    content: body,
    nav,
    extraHead,
  });
}

/**
 * Parse the body of an incoming request. Supports application/x-www-form-
 * urlencoded payloads, which are produced by HTML forms. Returns a
 * promise that resolves to an object containing key/value pairs.
 *
 * @param {http.IncomingMessage} req
 */
function parseRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (!body) {
        return resolve({});
      }
      const contentType = req.headers["content-type"] || "";
      if (contentType.startsWith("application/x-www-form-urlencoded")) {
        resolve(querystring.parse(body));
      } else {
        try {
          const parsed = JSON.parse(body);
          resolve(parsed);
        } catch (err) {
          resolve({});
        }
      }
    });
  });
}

/**
 * Serve a static asset from the public directory. If the file does not
 * exist, respond with a 404 status. Static assets include CSS and
 * client‑side JavaScript.
 *
 * @param {string} filePath
 * @param {http.ServerResponse} res
 */
function serveStatic(filePath, res) {
  const fullPath = path.join(__dirname, "public", filePath);
  if (!fs.existsSync(fullPath)) {
    sendResponse(res, 404, { "Content-Type": "text/plain" }, "Not Found");
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const mimeTypes = {
    ".css": "text/css",
    ".js": "text/javascript",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
  };
  const contentType = mimeTypes[ext] || "application/octet-stream";
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      sendResponse(res, 500, { "Content-Type": "text/plain" }, "Server Error");
    } else {
      sendResponse(res, 200, { "Content-Type": contentType }, content);
    }
  });
}

/**
 * Build the HTML for the admin navigation bar. Links rendered here
 * correspond to admin functionality. Highlights of the active page are not
 * implemented to keep the markup simple.
 */
function buildAdminNav() {
  return `
    <a href="/admin/dashboard">Dashboard</a>
    <a href="/admin/students">Students</a>
    <a href="/admin/tests">Tests</a>
    <a href="/admin/analytics">Analytics</a>
    <a href="/admin/logout">Logout</a>
  `;
}

/**
 * Build the HTML for the student navigation bar.
 */
function buildStudentNav() {
  return `
    <a href="/student/dashboard">Dashboard</a>
    <a href="/student/logout">Logout</a>
  `;
}

/**
 * Render an error or success message block. Accepts a message string and
 * a type ("error" or "success") and returns a styled div. If no message
 * is provided an empty string is returned.
 *
 * @param {string} message
 * @param {string} type
 */
function renderMessage(message, type = "error") {
  if (!message) return "";
  const cssClass = type === "success" ? "message success" : "message error";
  return `<div class="${cssClass}">${message}</div>`;
}

/**
 * The main HTTP server callback. Routes incoming requests to the
 * appropriate handler based on the request path and method. Each handler
 * either sends a complete response or delegates to helper functions.
 */
const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host}`);
    const pathname = urlObj.pathname;
    const method = req.method.toUpperCase();
    const session = getSession(req);

    // Serve static files from /static
    if (pathname.startsWith("/static/")) {
      const assetPath = pathname.replace("/static/", "");
      return serveStatic(assetPath, res);
    }

    // Handle root: redirect to appropriate login or dashboard
    if (pathname === "/") {
      if (session && session.type === "admin") {
        res.writeHead(302, { Location: "/admin/dashboard" });
        return res.end();
      } else if (session && session.type === "student") {
        res.writeHead(302, { Location: "/student/dashboard" });
        return res.end();
      } else {
        // Home page: offer selection of login types
        const body = `
          <div class="hero">
            <img src="/static/hero.png" alt="Quiz Banner" class="hero-img">
            <div class="hero-text">
              <h2>Welcome to the Quiz Application</h2>
              <p>Sharpen your knowledge and challenge yourself</p>
            </div>
          </div>
          <p style="text-align:center; margin-top:30px; font-size:1.1em;">Please select your role to begin:</p>
          <div class="role-buttons">
            <a href="/admin/login"><button>Admin Login</button></a>
            <a href="/student/login"><button>Student Login</button></a>
          </div>
          <!-- Instructions for admin and student users -->
          <div class="instructions-section">
            <div class="instruction-box">
              <h3>Admin Instructions</h3>
              <ul>
                <li>Log in using your administrator credentials.</li>
                <li>Add or remove students via the Students section.</li>
                <li>Create tests, set durations and import AI‑generated questions by topic.</li>
                <li>Review analytics to track student performance and download reports.</li>
              </ul>
            </div>
            <div class="instruction-box">
              <h3>Student Instructions</h3>
              <ul>
                <li>Log in with your assigned roll number and password.</li>
                <li>Select a test from the dashboard to begin.</li>
                <li>Answer all questions within the allotted time and submit your test.</li>
                <li>View your results immediately and track your progress over time.</li>
              </ul>
            </div>
          </div>
        `;
        // Provide custom styling for hero section via extra head
        const extraHead = `
          <style>
            /* Hero banner styling for enterprise look */
            .hero { position: relative; overflow: hidden; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.1); height: 320px; margin-bottom: 30px; }
            .hero img { width: 100%; height: 100%; object-fit: cover; display: block; }
            .hero-text { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); text-align: center; padding: 20px 25px; background: rgba(0,0,0,0.45); border-radius: 8px; }
            .hero-text h2 { font-size: 2em; margin-bottom: 8px; color: #ffffff; }
            .hero-text p { font-size: 1.1em; color: #e0e0e0; margin: 0; }
            .role-buttons { display:flex; justify-content:center; gap:20px; margin-top:20px; }
            .role-buttons a button { min-width:140px; font-size:16px; }
          </style>
        `;
        const html = buildPage("Welcome", body, "", extraHead);
        return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
      }
    }

    /**
     * =======================
     * Admin Authentication
     * =======================
     */
    if (pathname === "/admin/login" && method === "GET") {
      // Redirect admin to dashboard if already logged in
      if (session && session.type === "admin") {
        res.writeHead(302, { Location: "/admin/dashboard" });
        return res.end();
      }
      const error = urlObj.searchParams.get("error");
      const messageBlock = error
        ? renderMessage("Invalid credentials. Please try again.", "error")
        : "";
      const form = `
        <h2>Admin Login</h2>
        ${messageBlock}
        <form method="POST" action="/admin/login">
          <label for="username">Username</label>
          <input type="text" id="username" name="username" required>
          <label for="password">Password</label>
          <input type="password" id="password" name="password" required>
          <button type="submit">Login</button>
        </form>
      `;
      const html = buildPage("Admin Login", form);
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    if (pathname === "/admin/login" && method === "POST") {
      const body = await parseRequestBody(req);
      const { username, password } = body;
      const data = readData();
      const admin = data.admins.find((a) => a.username === username);
      if (admin && admin.password === hashPassword(password || "")) {
        const token = generateSessionToken();
        sessions[token] = { type: "admin", username };
        res.writeHead(302, {
          Location: "/admin/dashboard",
          "Set-Cookie": `session=${token}; HttpOnly; Path=/`,
        });
        return res.end();
      } else {
        // Invalid credentials
        res.writeHead(302, { Location: "/admin/login?error=1" });
        return res.end();
      }
    }

    if (pathname === "/admin/logout" && method === "GET") {
      // Destroy session
      const cookieHeader = req.headers.cookie || "";
      cookieHeader.split(";").forEach((part) => {
        const [key, value] = part.trim().split("=");
        if (key === "session" && value && sessions[value]) {
          delete sessions[value];
        }
      });
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": "session=; Max-Age=0; Path=/",
      });
      return res.end();
    }

    /**
     * =======================
     * Admin Dashboard
     * =======================
     */
    if (pathname === "/admin/dashboard" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const data = readData();
      // Build rich dashboard cards for admin actions
      const body = `
        <h2>Welcome, ${session.username}</h2>
        <div class="dashboard-cards">
          <a href="/admin/students" class="dashboard-card">
            <h3>Manage Students</h3>
            <p>Add, remove or update student details.</p>
          </a>
          <a href="/admin/tests" class="dashboard-card">
            <h3>Manage Tests</h3>
            <p>Create, edit and schedule tests.</p>
          </a>
          <a href="/admin/analytics" class="dashboard-card">
            <h3>View Analytics</h3>
            <p>Compare scores and track performance.</p>
          </a>
          <a href="/admin/logout" class="dashboard-card">
            <h3>Logout</h3>
            <p>Sign out of your account.</p>
          </a>
        </div>
      `;
      const html = buildPage("Admin Dashboard", body, buildAdminNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    /**
     * =======================
     * Manage Students
     * =======================
     */
    if (pathname === "/admin/students" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const data = readData();
      const studentsRows = data.students
        .map((s) => {
          return `<tr><td>${s.roll}</td><td>${s.name || ""}</td><td><a href="/admin/students/delete?roll=${encodeURIComponent(s.roll)}" onclick="return confirm('Delete student ${s.roll}?');">Delete</a></td></tr>`;
        })
        .join("");
      const message =
        urlObj.searchParams.get("m") === "added"
          ? renderMessage("Student added successfully.", "success")
          : urlObj.searchParams.get("m") === "deleted"
            ? renderMessage("Student removed.", "success")
            : urlObj.searchParams.get("m") === "exists"
              ? renderMessage("Student already exists.", "error")
              : "";
      const content = `
        <h2>Manage Students</h2>
        ${message}
        <h3>Add Student</h3>
        <form method="POST" action="/admin/students/add">
          <label for="roll">Roll Number</label>
          <input type="text" id="roll" name="roll" required>
          <label for="name">Name</label>
          <input type="text" id="name" name="name" required>
          <label for="password">Password</label>
          <input type="password" id="password" name="password" required>
          <button type="submit">Add Student</button>
        </form>
        <h3>Existing Students</h3>
        <table>
          <tr><th>Roll</th><th>Name</th><th>Actions</th></tr>
          ${studentsRows || '<tr><td colspan="3">No students yet.</td></tr>'}
        </table>
      `;
      const html = buildPage("Manage Students", content, buildAdminNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    if (pathname === "/admin/students/add" && method === "POST") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const body = await parseRequestBody(req);
      const roll = (body.roll || "").trim();
      const name = (body.name || "").trim();
      const password = body.password || "";
      const data = readData();
      if (data.students.some((s) => s.roll === roll)) {
        res.writeHead(302, { Location: "/admin/students?m=exists" });
        return res.end();
      }
      data.students.push({ roll, name, password: hashPassword(password) });
      writeData(data);
      res.writeHead(302, { Location: "/admin/students?m=added" });
      return res.end();
    }

    if (pathname === "/admin/students/delete" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const roll = urlObj.searchParams.get("roll");
      const data = readData();
      const index = data.students.findIndex((s) => s.roll === roll);
      if (index !== -1) {
        data.students.splice(index, 1);
        // Also remove this student's results
        data.results = data.results.filter((r) => r.student_roll !== roll);
        writeData(data);
      }
      res.writeHead(302, { Location: "/admin/students?m=deleted" });
      return res.end();
    }

    /**
     * =======================
     * Manage Tests
     * =======================
     */
    if (pathname === "/admin/tests" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const data = readData();
      const testsRows = data.tests
        .map((t) => {
          return `<tr><td>${t.id}</td><td>${t.title}</td><td>${t.duration} mins</td><td>
          <a href="/admin/tests/questions?test_id=${t.id}">Questions</a> |
          <a href="/admin/tests/delete?id=${t.id}" onclick="return confirm('Delete test ${t.title}?');">Delete</a>
        </td></tr>`;
        })
        .join("");
      const message =
        urlObj.searchParams.get("m") === "added"
          ? renderMessage("Test created successfully.", "success")
          : urlObj.searchParams.get("m") === "deleted"
            ? renderMessage("Test deleted.", "success")
            : "";
      const content = `
        <h2>Manage Tests</h2>
        ${message}
        <h3>Create Test</h3>
        <form method="POST" action="/admin/tests/add">
          <label for="title">Test Title</label>
          <input type="text" id="title" name="title" required>
          <label for="duration">Duration (minutes)</label>
          <input type="number" id="duration" name="duration" min="1" required>
          <button type="submit">Create Test</button>
        </form>
        <h3>Existing Tests</h3>
        <table>
          <tr><th>ID</th><th>Title</th><th>Duration</th><th>Actions</th></tr>
          ${testsRows || '<tr><td colspan="4">No tests yet.</td></tr>'}
        </table>
      `;
      const html = buildPage("Manage Tests", content, buildAdminNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    if (pathname === "/admin/tests/add" && method === "POST") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const body = await parseRequestBody(req);
      const title = (body.title || "").trim();
      const duration = parseInt(body.duration, 10) || 0;
      const data = readData();
      const newId =
        data.tests.reduce((maxId, t) => Math.max(maxId, t.id || 0), 0) + 1;
      data.tests.push({ id: newId, title, duration, questions: [] });
      writeData(data);
      res.writeHead(302, { Location: "/admin/tests?m=added" });
      return res.end();
    }

    if (pathname === "/admin/tests/delete" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const id = parseInt(urlObj.searchParams.get("id"), 10);
      const data = readData();
      const index = data.tests.findIndex((t) => t.id === id);
      if (index !== -1) {
        data.tests.splice(index, 1);
        // Also remove results for this test
        data.results = data.results.filter((r) => r.test_id !== id);
        writeData(data);
      }
      res.writeHead(302, { Location: "/admin/tests?m=deleted" });
      return res.end();
    }

    /**
     * =======================
     * Manage Questions
     * =======================
     */
    if (pathname === "/admin/tests/questions" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (!test) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Test not found",
        );
      }
      const mParam = urlObj.searchParams.get("m");
      let msg = "";
      if (mParam === "qadded") {
        msg = renderMessage("Question added successfully.", "success");
      } else if (mParam === "qdeleted") {
        msg = renderMessage("Question deleted.", "success");
      } else if (mParam === "qupdated") {
        msg = renderMessage("Question updated.", "success");
      } else if (mParam) {
        // decode URI component for arbitrary error messages passed via query
        msg = renderMessage(decodeURIComponent(mParam), "error");
      }
      const questionsRows = test.questions
        .map((q) => {
          return `<tr><td>${q.id}</td><td>${q.question}</td><td>
          <a href="/admin/tests/questions/edit?test_id=${testId}&question_id=${q.id}">Edit</a> |
          <a href="/admin/tests/questions/delete?test_id=${testId}&question_id=${q.id}" onclick="return confirm('Delete question ${q.id}?');">Delete</a>
        </td></tr>`;
        })
        .join("");
      // Build the question management page content.
      // Provide a section to manually add a single question.
      const content = `
        <h2>Manage Questions for ${test.title}</h2>
        ${msg}
        <h3>Add Question</h3>
        <form method="POST" action="/admin/tests/questions/add?test_id=${testId}" class="add-question-form">
          <label for="question">Question Text</label>
          <input type="text" id="question" name="question" required>
          <label>Option 1</label>
          <input type="text" name="option1" required>
          <label>Option 2</label>
          <input type="text" name="option2" required>
          <label>Option 3</label>
          <input type="text" name="option3" required>
          <label>Option 4</label>
          <input type="text" name="option4" required>
          <label for="correct">Correct Option (1-4)</label>
          <input type="number" id="correct" name="correct" min="1" max="4" required>
          <button type="submit">Add Question</button>
        </form>

        <h3>Generate Questions with AI</h3>
        <p>Generate multiple-choice questions using AI based on any topic. Enter a topic or subject and the number of questions to generate. After generating, select the questions you want to add to this test.</p>
        <div class="ai-import-form">
          <label for="aiTopic">Topic</label>
          <input type="text" id="aiTopic" placeholder="e.g. Machine learning">
          <label for="aiAmount">Number of Questions (max 10)</label>
          <input type="number" id="aiAmount" min="1" max="10" value="5">
          <button type="button" id="generateBtn">Generate Questions</button>
        </div>
        <div id="generatedQuestions" class="generated-questions"></div>
        <div id="importActions" style="display:none; margin-top:10px;">
          <button type="button" id="addSelectedBtn">Add Selected Questions to Test</button>
        </div>

        <h3>Existing Questions</h3>
        <table>
          <tr><th>ID</th><th>Question</th><th>Actions</th></tr>
          ${questionsRows || '<tr><td colspan="3">No questions yet.</td></tr>'}
        </table>
        <p><a href="/admin/tests">Back to Tests</a></p>
      `;
      // Include Puter.js library and our custom script for AI import
      const extraHead = `
        <script src="https://js.puter.com/v2/"></script>
        <script src="/static/gpt-import.js"></script>
        <script>
          // Pass current test ID to the client-side script
          window.currentTestId = ${testId};
        </script>
      `;
      const html = buildPage(
        "Manage Questions",
        content,
        buildAdminNav(),
        extraHead,
      );
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    if (pathname === "/admin/tests/questions/add" && method === "POST") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (!test) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Test not found",
        );
      }
      const body = await parseRequestBody(req);
      const questionText = (body.question || "").trim();
      const option1 = (body.option1 || "").trim();
      const option2 = (body.option2 || "").trim();
      const option3 = (body.option3 || "").trim();
      const option4 = (body.option4 || "").trim();
      const correct = parseInt(body.correct, 10);
      const newQId =
        test.questions.reduce((maxId, q) => Math.max(maxId, q.id || 0), 0) + 1;
      test.questions.push({
        id: newQId,
        question: questionText,
        options: [option1, option2, option3, option4],
        correct,
      });
      writeData(data);
      res.writeHead(302, {
        Location: `/admin/tests/questions?test_id=${testId}&m=qadded`,
      });
      return res.end();
    }

    if (pathname === "/admin/tests/questions/delete" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const questionId = parseInt(urlObj.searchParams.get("question_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (test) {
        const idx = test.questions.findIndex((q) => q.id === questionId);
        if (idx !== -1) {
          test.questions.splice(idx, 1);
          writeData(data);
        }
      }
      res.writeHead(302, {
        Location: `/admin/tests/questions?test_id=${testId}&m=qdeleted`,
      });
      return res.end();
    }

    if (pathname === "/admin/tests/questions/edit" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const questionId = parseInt(urlObj.searchParams.get("question_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (!test) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Test not found",
        );
      }
      const q = test.questions.find((q) => q.id === questionId);
      if (!q) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Question not found",
        );
      }
      const form = `
        <h2>Edit Question</h2>
        <form method="POST" action="/admin/tests/questions/edit?test_id=${testId}&question_id=${questionId}">
          <label for="question">Question Text</label>
          <input type="text" id="question" name="question" value="${q.question.replace(/"/g, "&quot;")}" required>
          <label>Option 1</label>
          <input type="text" name="option1" value="${q.options[0].replace(/"/g, "&quot;")}" required>
          <label>Option 2</label>
          <input type="text" name="option2" value="${q.options[1].replace(/"/g, "&quot;")}" required>
          <label>Option 3</label>
          <input type="text" name="option3" value="${q.options[2].replace(/"/g, "&quot;")}" required>
          <label>Option 4</label>
          <input type="text" name="option4" value="${q.options[3].replace(/"/g, "&quot;")}" required>
          <label for="correct">Correct Option (1-4)</label>
          <input type="number" id="correct" name="correct" min="1" max="4" value="${q.correct}" required>
          <button type="submit">Update Question</button>
        </form>
        <p><a href="/admin/tests/questions?test_id=${testId}">Back</a></p>
      `;
      const html = buildPage("Edit Question", form, buildAdminNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    if (pathname === "/admin/tests/questions/edit" && method === "POST") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const questionId = parseInt(urlObj.searchParams.get("question_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (!test) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Test not found",
        );
      }
      const qIndex = test.questions.findIndex((q) => q.id === questionId);
      if (qIndex === -1) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Question not found",
        );
      }
      const body = await parseRequestBody(req);
      test.questions[qIndex].question = (body.question || "").trim();
      test.questions[qIndex].options = [
        body.option1.trim(),
        body.option2.trim(),
        body.option3.trim(),
        body.option4.trim(),
      ];
      test.questions[qIndex].correct = parseInt(body.correct, 10);
      writeData(data);
      res.writeHead(302, {
        Location: `/admin/tests/questions?test_id=${testId}&m=qupdated`,
      });
      return res.end();
    }

    // Import questions from the Open Trivia DB API into a test
    if (pathname === "/admin/tests/questions/import" && method === "POST") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (!test) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Test not found",
        );
      }
      const body = await parseRequestBody(req);
      const amount = Math.min(Math.max(parseInt(body.amount, 10) || 1, 1), 10);
      const category = body.category || "";
      const difficulty = body.difficulty || "";
      try {
        const questions = await fetchTriviaQuestions(
          amount,
          category,
          difficulty,
        );
        // Assign new IDs sequentially after existing questions
        let nextId =
          test.questions.reduce((maxId, q) => Math.max(maxId, q.id || 0), 0) +
          1;
        questions.forEach((q) => {
          test.questions.push({
            id: nextId++,
            question: q.question,
            options: q.options,
            correct: q.correct,
          });
        });
        writeData(data);
        res.writeHead(302, {
          Location: `/admin/tests/questions?test_id=${testId}&m=qadded`,
        });
        return res.end();
      } catch (err) {
        console.error("Failed to fetch trivia questions", err);
        const errorMessage = encodeURIComponent(
          "Failed to fetch questions from API",
        );
        res.writeHead(302, {
          Location: `/admin/tests/questions?test_id=${testId}&m=${errorMessage}`,
        });
        return res.end();
      }
    }

    // Import multiple questions from AI (GPT) into a test. The client sends a JSON
    // payload containing an array of question objects with fields {question, options, correct}
    // where `correct` is a 1-based index. This endpoint is intended to be called via
    // JavaScript from the admin interface after generating questions using Puter.js.
    if (pathname === "/admin/tests/questions/import-gpt" && method === "POST") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (!test) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Test not found",
        );
      }
      // Parse JSON body
      let bodyData;
      try {
        const body = await parseRequestBody(req);
        bodyData = body; // parseRequestBody returns already parsed JSON for non-form content-type
      } catch (err) {
        return sendResponse(
          res,
          400,
          { "Content-Type": "text/plain" },
          "Invalid JSON",
        );
      }
      const questions = Array.isArray(bodyData.questions)
        ? bodyData.questions
        : [];
      if (questions.length === 0) {
        return sendResponse(
          res,
          400,
          { "Content-Type": "text/plain" },
          "No questions provided",
        );
      }
      // Determine the next ID for questions
      let nextId =
        test.questions.reduce((maxId, q) => Math.max(maxId, q.id || 0), 0) + 1;
      questions.forEach((q) => {
        // Ensure structure
        if (
          q &&
          typeof q.question === "string" &&
          Array.isArray(q.options) &&
          q.options.length === 4
        ) {
          const correctIndex = parseInt(q.correct, 10);
          // Constrain correct index to 1-4
          const correct =
            correctIndex >= 1 && correctIndex <= 4 ? correctIndex : 1;
          test.questions.push({
            id: nextId++,
            question: q.question.trim(),
            options: q.options.map((opt) => opt.trim()),
            correct,
          });
        }
      });
      writeData(data);
      // Respond with success and redirect
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    /**
     * =======================
     * Analytics
     * =======================
     */
    if (pathname === "/admin/analytics" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const data = readData();
      // Build student options
      const studentOptions = data.students
        .map((s) => `<option value="${s.roll}">${s.roll} - ${s.name}</option>`)
        .join("");
      const testOptions = data.tests
        .map((t) => `<option value="${t.id}">${t.title}</option>`)
        .join("");
      const content = `
        <h2>Analytics</h2>
        <p>Select a student to view their performance across tests:</p>
        <form method="GET" action="/admin/analytics/student">
          <select name="roll" required>
            <option value="" disabled selected>Select student</option>
            ${studentOptions || "<option disabled>No students</option>"}
          </select>
          <button type="submit">View Student Performance</button>
        </form>
        <hr>
        <p>Select a test to compare student scores:</p>
        <form method="GET" action="/admin/analytics/test">
          <select name="test_id" required>
            <option value="" disabled selected>Select test</option>
            ${testOptions || "<option disabled>No tests</option>"}
          </select>
          <button type="submit">Compare Student Scores</button>
        </form>
      `;
      const html = buildPage("Analytics", content, buildAdminNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    if (pathname === "/admin/analytics/student" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const roll = urlObj.searchParams.get("roll");
      const data = readData();
      const student = data.students.find((s) => s.roll === roll);
      if (!student) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Student not found",
        );
      }
      // Get results for this student grouped by test
      const results = data.results.filter((r) => r.student_roll === roll);
      if (results.length === 0) {
        const content = `<h2>Performance for ${student.name} (${roll})</h2><p>No attempts yet.</p><p><a href="/admin/analytics">Back</a></p>`;
        const html = buildPage("Student Performance", content, buildAdminNav());
        return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
      }
      // Map test IDs to test titles
      const testMap = {};
      data.tests.forEach((t) => (testMap[t.id] = t.title));
      // Prepare latest result per test
      const latestByTest = {};
      results.forEach((r) => {
        if (
          !latestByTest[r.test_id] ||
          new Date(r.date) > new Date(latestByTest[r.test_id].date)
        ) {
          latestByTest[r.test_id] = r;
        }
      });
      const labels = Object.keys(latestByTest).map((testId) => testMap[testId]);
      const scores = Object.values(latestByTest).map((r) => r.score);
      // Build rows with horizontal bars like the test comparison page
      const rows = labels
        .map((label, i) => {
          const percent = scores[i];
          const barWidth = percent;
          return `<tr>
          <td>${label}</td>
          <td>${percent}%</td>
          <td>
            <div style="background:#3498db; height:20px; width:${barWidth}%; border-radius:4px; position:relative;">
              <span style="position:absolute; right:5px; top:0; color:#fff; font-size:12px; line-height:20px;">${percent}%</span>
            </div>
          </td>
        </tr>`;
        })
        .join("");
      const content = `
        <h2>Performance for ${student.name} (${roll})</h2>
        <table>
          <tr><th>Test</th><th>Percentage</th><th>Performance</th></tr>
          ${rows}
        </table>
        <div style="margin-top:20px; display:flex; justify-content:flex-start; gap:15px; align-items:center;">
          <button onclick="window.print()">Download Report</button>
          <a href="/admin/analytics">Back</a>
        </div>
      `;
      const html = buildPage("Student Performance", content, buildAdminNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    if (pathname === "/admin/analytics/test" && method === "GET") {
      if (!session || session.type !== "admin") {
        res.writeHead(302, { Location: "/admin/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (!test) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Test not found",
        );
      }
      // Gather latest result per student for this test
      const studentResultsMap = {};
      data.results
        .filter((r) => r.test_id === testId)
        .forEach((r) => {
          if (
            !studentResultsMap[r.student_roll] ||
            new Date(r.date) > new Date(studentResultsMap[r.student_roll].date)
          ) {
            studentResultsMap[r.student_roll] = r;
          }
        });
      const entries = Object.entries(studentResultsMap);
      if (entries.length === 0) {
        const content = `<h2>Comparison for ${test.title}</h2><p>No attempts for this test yet.</p><p><a href="/admin/analytics">Back</a></p>`;
        const html = buildPage("Test Comparison", content, buildAdminNav());
        return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
      }
      // Build ranking table with bars scaled against 100 for percentage display
      const rows = entries
        .map(([roll, r]) => {
          const studentName =
            (data.students.find((s) => s.roll === roll) || {}).name || roll;
          const percent = r.score; // r.score is already a percentage
          const barWidth = percent; // width based on percentage
          return `<tr>
          <td>${studentName}</td>
          <td>${percent}%</td>
          <td>
            <div style="background:#3498db; height:20px; width:${barWidth}%; border-radius:4px; position:relative;">
              <span style="position:absolute; right:5px; top:0; color:#fff; font-size:12px; line-height:20px;">${percent}%</span>
            </div>
          </td>
        </tr>`;
        })
        .join("");
      const content = `
        <h2>Comparison for ${test.title}</h2>
        <table>
          <tr><th>Student</th><th>Percentage</th><th>Performance</th></tr>
          ${rows}
        </table>
        <div style="margin-top:20px; display:flex; justify-content:flex-start; gap:15px; align-items:center;">
          <button onclick="window.print()">Download Report</button>
          <a href="/admin/analytics">Back</a>
        </div>
      `;
      const html = buildPage("Test Comparison", content, buildAdminNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    /**
     * =======================
     * Student Authentication
     * =======================
     */
    if (pathname === "/student/login" && method === "GET") {
      // Redirect to dashboard if already logged in
      if (session && session.type === "student") {
        res.writeHead(302, { Location: "/student/dashboard" });
        return res.end();
      }
      const error = urlObj.searchParams.get("error");
      const messageBlock = error
        ? renderMessage("Invalid roll number or password.", "error")
        : "";
      const form = `
        <h2>Student Login</h2>
        ${messageBlock}
        <form method="POST" action="/student/login">
          <label for="roll">Roll Number</label>
          <input type="text" id="roll" name="roll" required>
          <label for="password">Password</label>
          <input type="password" id="password" name="password" required>
          <button type="submit">Login</button>
        </form>
      `;
      const html = buildPage("Student Login", form);
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    if (pathname === "/student/login" && method === "POST") {
      const body = await parseRequestBody(req);
      const roll = (body.roll || "").trim();
      const password = body.password || "";
      const data = readData();
      const student = data.students.find((s) => s.roll === roll);
      if (student && student.password === hashPassword(password)) {
        const token = generateSessionToken();
        sessions[token] = { type: "student", roll };
        res.writeHead(302, {
          Location: "/student/dashboard",
          "Set-Cookie": `session=${token}; HttpOnly; Path=/`,
        });
        return res.end();
      } else {
        res.writeHead(302, { Location: "/student/login?error=1" });
        return res.end();
      }
    }

    if (pathname === "/student/logout" && method === "GET") {
      // Destroy session
      const cookieHeader = req.headers.cookie || "";
      cookieHeader.split(";").forEach((part) => {
        const [key, value] = part.trim().split("=");
        if (key === "session" && value && sessions[value]) {
          delete sessions[value];
        }
      });
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": "session=; Max-Age=0; Path=/",
      });
      return res.end();
    }

    /**
     * =======================
     * Student Dashboard
     * =======================
     */
    if (pathname === "/student/dashboard" && method === "GET") {
      if (!session || session.type !== "student") {
        res.writeHead(302, { Location: "/student/login" });
        return res.end();
      }
      const data = readData();
      // Build lists for available tests
      const testsList = data.tests
        .map((t) => {
          return `<div style="margin-bottom:10px;"><strong>${t.title}</strong> (${t.duration} mins) — <a href="/student/test?test_id=${t.id}">Start</a></div>`;
        })
        .join("");
      // List previous results for this student
      const myResults = data.results.filter(
        (r) => r.student_roll === session.roll,
      );
      const resultsRows = myResults
        .map((r) => {
          const test = data.tests.find((t) => t.id === r.test_id);
          const dateStr = new Date(r.date).toLocaleString();
          return `<tr><td>${test ? test.title : "Test " + r.test_id}</td><td>${r.score}%</td><td>${r.correct_count}</td><td>${r.wrong_count}</td><td>${dateStr}</td></tr>`;
        })
        .join("");
      const content = `
        <h2>Welcome, ${session.roll}</h2>
        <div class="dashboard-cards">
          <div class="dashboard-card">
            <h3>Available Tests</h3>
            ${testsList || "<p>No tests available.</p>"}
          </div>
          <div class="dashboard-card">
            <h3>Your Previous Results</h3>
            <table>
              <tr><th>Test</th><th>Percentage</th><th>Correct</th><th>Wrong</th><th>Date</th></tr>
              ${resultsRows || '<tr><td colspan="5">No attempts yet.</td></tr>'}
            </table>
          </div>
        </div>
      `;
      const html = buildPage("Student Dashboard", content, buildStudentNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    /**
     * =======================
     * Student Test Taking
     * =======================
     */
    if (pathname === "/student/test" && method === "GET") {
      if (!session || session.type !== "student") {
        res.writeHead(302, { Location: "/student/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (!test) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Test not found",
        );
      }
      if (test.questions.length === 0) {
        const content = `<p>This test has no questions yet.</p><p><a href="/student/dashboard">Back</a></p>`;
        const html = buildPage("No Questions", content, buildStudentNav());
        return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
      }
      // Build form with all questions
      let questionsHtml = "";
      test.questions.forEach((q, idx) => {
        questionsHtml += `<div class="question-block">
          <p><strong>Q${idx + 1}. ${q.question}</strong></p>
          ${q.options
            .map((opt, optIdx) => {
              const optNum = optIdx + 1;
              return `
            <div><label><input type="radio" name="q${q.id}" value="${optNum}" required> ${opt}</label></div>
            `;
            })
            .join("")}
        </div><hr>`;
      });
      const durationSeconds = test.duration * 60;
      const content = `
        <h2>${test.title}</h2>
        <p>Time remaining: <span id="timer"></span></p>
        <form id="testForm" method="POST" action="/student/test/submit?test_id=${test.id}">
          ${questionsHtml}
          <button type="submit">Submit Test</button>
        </form>
        <script>
        (function() {
          var duration = ${durationSeconds};
          function updateTimer() {
            var minutes = Math.floor(duration / 60);
            var seconds = duration % 60;
            document.getElementById('timer').textContent = minutes + ':' + (seconds < 10 ? '0' + seconds : seconds);
            if (duration <= 0) {
              clearInterval(timerInterval);
              document.getElementById('testForm').submit();
            }
            duration--;
          }
          updateTimer();
          var timerInterval = setInterval(updateTimer, 1000);
        })();
        </script>
      `;
      const html = buildPage(test.title, content, buildStudentNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    if (pathname === "/student/test/submit" && method === "POST") {
      if (!session || session.type !== "student") {
        res.writeHead(302, { Location: "/student/login" });
        return res.end();
      }
      const testId = parseInt(urlObj.searchParams.get("test_id"), 10);
      const data = readData();
      const test = data.tests.find((t) => t.id === testId);
      if (!test) {
        return sendResponse(
          res,
          404,
          { "Content-Type": "text/plain" },
          "Test not found",
        );
      }
      const body = await parseRequestBody(req);
      let correctCount = 0;
      let wrongCount = 0;
      test.questions.forEach((q) => {
        const selected = parseInt(body["q" + q.id], 10);
        if (selected === q.correct) {
          correctCount++;
        } else {
          wrongCount++;
        }
      });
      const totalQuestions = test.questions.length;
      const score = Math.round((correctCount / totalQuestions) * 100);
      const resultRecord = {
        student_roll: session.roll,
        test_id: testId,
        score,
        correct_count: correctCount,
        wrong_count: wrongCount,
        date: new Date().toISOString(),
      };
      data.results.push(resultRecord);
      writeData(data);
      // Show result page
      const content = `
        <h2>${test.title} – Result</h2>
        <p>Total Questions: ${totalQuestions}</p>
        <p>Correct Answers: ${correctCount}</p>
        <p>Wrong Answers: ${wrongCount}</p>
        <p>Your Score: ${score}%</p>
        <div style="margin-top:20px; display:flex; justify-content:flex-start; gap:15px; align-items:center;">
          <button onclick="window.print()">Download Report</button>
          <a href="/student/dashboard">Back to Dashboard</a>
        </div>
      `;
      const html = buildPage("Test Result", content, buildStudentNav());
      return sendResponse(res, 200, { "Content-Type": "text/html" }, html);
    }

    // Catch all: Not found
    return sendResponse(
      res,
      404,
      { "Content-Type": "text/plain" },
      "Page not found",
    );
  } catch (err) {
    console.error(err);
    return sendResponse(
      res,
      500,
      { "Content-Type": "text/plain" },
      "Internal server error",
    );
  }
});

// Start the server
const PORT = process.env.PORT || 3000;

if (process.env.VERCEL) {
  module.exports = server;
} else {
  server.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
  });
}
