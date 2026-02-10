/*
 * Client-side script to integrate Puter.js for generating multiple choice
 * questions with AI. Admins can enter any topic and generate a set of
 * questions using GPT models via Puter.js. The generated questions are
 * displayed with checkboxes, allowing the admin to select which questions
 * should be added to the current test. When the admin clicks the add
 * button, the selected questions are sent to the server via a POST request.
 */

// Ensure the DOM is loaded before binding event handlers
document.addEventListener('DOMContentLoaded', function () {
  const topicInput = document.getElementById('aiTopic');
  const amountInput = document.getElementById('aiAmount');
  const generateBtn = document.getElementById('generateBtn');
  const generatedContainer = document.getElementById('generatedQuestions');
  const importActions = document.getElementById('importActions');
  const addSelectedBtn = document.getElementById('addSelectedBtn');

  // Store generated questions globally so we can reference them when adding
  window.generatedQuestions = [];

  // Helper to clear the generated questions UI
  function clearGenerated() {
    generatedContainer.innerHTML = '';
    importActions.style.display = 'none';
    window.generatedQuestions = [];
  }

  // Generate questions using Puter.js
  async function handleGenerate() {
    const topic = topicInput.value.trim();
    const amount = parseInt(amountInput.value, 10) || 1;
    if (!topic) {
      alert('Please enter a topic to generate questions.');
      return;
    }
    if (amount < 1 || amount > 10) {
      alert('Please enter a number of questions between 1 and 10.');
      return;
    }
    clearGenerated();
    // Show loading indicator
    generatedContainer.innerHTML = '<p>Generating questions, please wait...</p>';
    try {
      const prompt = `Generate ${amount} unique multiple-choice questions about ${topic}. ` +
        `Each question should have exactly four answer options. Provide the result strictly in JSON format as an array of objects with fields: question (string), options (array of four strings), correct (integer 1-4 representing the correct option index starting from 1). ` +
        `Do not include any surrounding code fences, markdown, or commentary. Only output the JSON array.`;
      // Call Puter AI using the nano model for speed; fallback to default if not available
      const resp = await puter.ai.chat(prompt, { model: 'gpt-5-nano' });
      // The response can be a simple string or an object with message property
      let text = resp;
      if (resp && typeof resp === 'object') {
        if (resp.message && typeof resp.message.content === 'string') {
          text = resp.message.content;
        } else if (typeof resp.text === 'string') {
          text = resp.text;
        }
      }
      if (typeof text !== 'string') {
        throw new Error('Unexpected AI response format');
      }
      // Remove code fences if present
      let jsonString = text.trim();
      // Strip ```json ... ``` or ``` ... ``` wrappers
      if (jsonString.startsWith('```')) {
        jsonString = jsonString.replace(/^```[a-zA-Z]*\n/, '').replace(/```\s*$/, '');
      }
      // Attempt to parse JSON
      let parsed;
      try {
        parsed = JSON.parse(jsonString);
      } catch (err) {
        console.error('Failed to parse AI response:', err, jsonString);
        generatedContainer.innerHTML = '<p style="color:red;">Failed to parse generated questions. Please try again or refine your topic.</p>';
        return;
      }
      // Ensure we have an array of questions
      if (!Array.isArray(parsed)) {
        generatedContainer.innerHTML = '<p style="color:red;">Unexpected AI response. Please try again.</p>';
        return;
      }
      // Map and normalize questions
      window.generatedQuestions = parsed.map(item => {
        const question = (item.question || '').toString().trim();
        // Options may come as array of strings or objects
        const options = Array.isArray(item.options) ? item.options.map(opt => opt.toString().trim()) : [];
        // Determine correct index: item.correct may be 1-based index; item.correctIndex may be 0-based
        let correct = 1;
        if (typeof item.correct === 'number') {
          correct = item.correct;
        } else if (typeof item.correctIndex === 'number') {
          correct = item.correctIndex + 1;
        }
        // Constrain correct within 1-4
        if (correct < 1 || correct > 4) correct = 1;
        return { question, options, correct };
      }).filter(q => q.question && q.options.length === 4);
      if (window.generatedQuestions.length === 0) {
        generatedContainer.innerHTML = '<p style="color:red;">No valid questions generated. Please try again.</p>';
        return;
      }
      // Display questions with checkboxes
      const html = window.generatedQuestions.map((q, idx) => {
        const optionsList = q.options.map((opt, i) => `<li>${String.fromCharCode(65 + i)}. ${opt}</li>`).join('');
        return `
          <div class="gen-card">
            <input type="checkbox" id="genCheck${idx}" data-index="${idx}">
            <label for="genCheck${idx}" class="gen-question"><strong>Q${idx + 1}:</strong> ${q.question}</label>
            <ul class="gen-options">${optionsList}</ul>
            <p class="gen-correct">Correct Answer: Option ${q.correct}</p>
          </div>
        `;
      }).join('');
      generatedContainer.innerHTML = html;
      importActions.style.display = 'block';
    } catch (err) {
      console.error(err);
      generatedContainer.innerHTML = `<p style="color:red;">Error generating questions: ${err.message}</p>`;
    }
  }

  // Add selected questions to the current test
  async function handleAddSelected() {
    // Collect selected indices
    const checkboxes = generatedContainer.querySelectorAll('input[type="checkbox"]');
    const selected = [];
    checkboxes.forEach(cb => {
      if (cb.checked) {
        const idx = parseInt(cb.getAttribute('data-index'), 10);
        if (!isNaN(idx)) {
          selected.push(idx);
        }
      }
    });
    if (selected.length === 0) {
      alert('Please select at least one question to add.');
      return;
    }
    const questionsToSend = selected.map(i => window.generatedQuestions[i]);
    try {
      const response = await fetch(`/admin/tests/questions/import-gpt?test_id=${encodeURIComponent(window.currentTestId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questions: questionsToSend })
      });
      if (response.ok) {
        // Reload page to show added questions
        window.location.reload();
      } else {
        const text = await response.text();
        alert('Failed to add questions: ' + text);
      }
    } catch (err) {
      alert('Error sending questions: ' + err.message);
    }
  }

  generateBtn.addEventListener('click', handleGenerate);
  addSelectedBtn.addEventListener('click', handleAddSelected);
});