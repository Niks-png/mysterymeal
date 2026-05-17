const express = require('express');
const cors = require('cors');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// TheMealDB — completely free, no API key needed
const MEAL_DB = 'https://www.themealdb.com/api/json/v1/1';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── HELPERS ──────────────────────────────────────────────────────────────────

// TheMealDB stores ingredients as ingredient1..ingredient20 + measure1..measure20
function extractIngredients(meal) {
  const ingredients = [];
  for (let i = 1; i <= 20; i++) {
    const name = meal[`strIngredient${i}`];
    const measure = meal[`strMeasure${i}`];
    if (name && name.trim()) {
      ingredients.push({
        name: name.trim().toLowerCase(),
        measure: measure ? measure.trim() : '',
      });
    }
  }
  return ingredients;
}

// Score how well a meal matches the user's ingredients
function scoreMatch(meal, userIngredients) {
  const mealIngredients = extractIngredients(meal);
  const userSet = userIngredients.map(i => i.toLowerCase().trim());

  const used = [];
  const missed = [];

  mealIngredients.forEach(ing => {
    const matched = userSet.some(u =>
      ing.name.includes(u) || u.includes(ing.name)
    );
    if (matched) used.push(ing);
    else missed.push(ing);
  });

  const score = mealIngredients.length > 0
    ? (used.length / mealIngredients.length) * 100
    : 0;

  return { usedIngredients: used, missedIngredients: missed, score };
}

// Estimate cook time from instruction text
function estimateCookTime(instructions) {
  if (!instructions) return 30;
  const match = instructions.match(/(\d+)\s*(?:to\s*\d+\s*)?(?:minutes?|mins?)/i);
  if (match) {
    const t = parseInt(match[1]);
    if (t > 5 && t <= 180) return t;
  }
  const words = instructions.split(' ').length;
  if (words < 100) return 15;
  if (words < 200) return 25;
  if (words < 350) return 35;
  if (words < 500) return 50;
  return 60;
}

// ─── ROUTE: Search recipes by ingredients ─────────────────────────────────────
// GET /api/recipes?ingredients=chicken,garlic,tomato&maxTime=30
app.get('/api/recipes', async (req, res) => {
  const { ingredients, maxTime } = req.query;

  if (!ingredients || ingredients.trim() === '') {
    return res.status(400).json({ error: 'Please provide at least one ingredient.' });
  }

  const userIngredients = ingredients.split(',').map(i => i.trim()).filter(Boolean);

  try {
    // Step 1: Search TheMealDB for each ingredient, collect unique meals
    const mealMap = new Map();

    await Promise.all(userIngredients.map(async (ingredient) => {
      const url = `${MEAL_DB}/filter.php?i=${encodeURIComponent(ingredient)}`;
      const r = await fetch(url);
      const data = await r.json();
      if (data.meals) {
        data.meals.forEach(m => {
          if (!mealMap.has(m.idMeal)) mealMap.set(m.idMeal, m);
        });
      }
    }));

    if (mealMap.size === 0) {
      return res.status(404).json({
        error: `No recipes found with: ${userIngredients.join(', ')}. Try ingredients like chicken, pasta, tomato, or garlic!`
      });
    }

    // Step 2: Get full details for each meal
    const mealIds = Array.from(mealMap.keys()).slice(0, 20);
    const detailResults = await Promise.all(
      mealIds.map(async (id) => {
        const r = await fetch(`${MEAL_DB}/lookup.php?i=${id}`);
        const d = await r.json();
        return d.meals ? d.meals[0] : null;
      })
    );

    const meals = detailResults.filter(Boolean);

    // Step 3: Score each meal by ingredient match
    let scored = meals.map(meal => {
      const { usedIngredients, missedIngredients, score } = scoreMatch(meal, userIngredients);
      const estTime = estimateCookTime(meal.strInstructions);
      return {
        id: meal.idMeal,
        title: meal.strMeal,
        image: meal.strMealThumb,
        category: meal.strCategory,
        area: meal.strArea,
        instructions: meal.strInstructions,
        sourceUrl: meal.strSource || `https://www.themealdb.com/meal/${meal.idMeal}`,
        youtubeUrl: meal.strYoutube || null,
        readyInMinutes: estTime,
        usedIngredients,
        missedIngredients,
        usedIngredientCount: usedIngredients.length,
        missedIngredientCount: missedIngredients.length,
        totalIngredientCount: usedIngredients.length + missedIngredients.length,
        score: Math.round(score),
      };
    });

    // Step 4: Filter by cook time if requested
    if (maxTime) {
      const max = parseInt(maxTime);
      scored = scored.filter(r => r.readyInMinutes <= max);
      if (scored.length === 0) {
        return res.status(404).json({
          error: `No recipes found under ${maxTime} minutes. Try increasing the time limit.`
        });
      }
    }

    // Step 5: Sort — best match first
    scored.sort((a, b) => b.score - a.score || a.missedIngredientCount - b.missedIngredientCount);

    res.json({ recipes: scored.slice(0, 12), total: scored.length });

  } catch (err) {
    console.error('Recipe search error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─── ROUTE: Full recipe detail ────────────────────────────────────────────────
app.get('/api/recipe/:id', async (req, res) => {
  try {
    const r = await fetch(`${MEAL_DB}/lookup.php?i=${req.params.id}`);
    const data = await r.json();
    if (!data.meals) return res.status(404).json({ error: 'Recipe not found' });
    const meal = data.meals[0];
    res.json({
      id: meal.idMeal,
      title: meal.strMeal,
      image: meal.strMealThumb,
      category: meal.strCategory,
      area: meal.strArea,
      instructions: meal.strInstructions,
      ingredients: extractIngredients(meal),
      sourceUrl: meal.strSource,
      youtubeUrl: meal.strYoutube,
    });
  } catch {
    res.status(500).json({ error: 'Could not fetch recipe.' });
  }
});

// ─── ROUTE: AI Suggestions — "what else do you need?" ────────────────────────
// GET /api/suggestions?ingredients=chicken,garlic
// Finds the top near-match recipe and tells you what's missing to complete it
app.get('/api/suggestions', async (req, res) => {
  const { ingredients } = req.query;
  if (!ingredients) return res.status(400).json({ error: 'ingredients required' });

  const userIngredients = ingredients.split(',').map(i => i.trim().toLowerCase()).filter(Boolean);

  try {
    // Search for meals matching the user's ingredients
    const mealMap = new Map();
    await Promise.all(userIngredients.map(async (ingredient) => {
      const r = await fetch(`${MEAL_DB}/filter.php?i=${encodeURIComponent(ingredient)}`);
      const data = await r.json();
      if (data.meals) data.meals.forEach(m => { if (!mealMap.has(m.idMeal)) mealMap.set(m.idMeal, m); });
    }));

    if (mealMap.size === 0) return res.json({ suggestions: [] });

    // Get full details for top 10 candidates
    const ids = Array.from(mealMap.keys()).slice(0, 10);
    const details = await Promise.all(ids.map(async id => {
      const r = await fetch(`${MEAL_DB}/lookup.php?i=${id}`);
      const d = await r.json();
      return d.meals ? d.meals[0] : null;
    }));

    // Find the recipe with the best match score (but still has missing ingredients)
    let bestRecipe = null;
    let bestScore = -1;

    details.filter(Boolean).forEach(meal => {
      const { usedIngredients, missedIngredients, score } = scoreMatch(meal, userIngredients);
      // Only suggest if user has at least 40% of ingredients but is missing some
      if (score >= 40 && missedIngredients.length > 0 && score > bestScore) {
        bestScore = score;
        bestRecipe = { meal, usedIngredients, missedIngredients, score };
      }
    });

    if (!bestRecipe) return res.json({ suggestions: [] });

    res.json({
      suggestions: bestRecipe.missedIngredients.slice(0, 6), // top 6 missing
      forRecipe: bestRecipe.meal.strMeal,
      matchScore: Math.round(bestRecipe.score),
      recipeImage: bestRecipe.meal.strMealThumb,
    });

  } catch (err) {
    console.error('Suggestions error:', err);
    res.status(500).json({ error: 'Could not generate suggestions.' });
  }
});

// ─── ROUTE: Categories ────────────────────────────────────────────────────────
app.get('/api/categories', async (req, res) => {
  try {
    const r = await fetch(`${MEAL_DB}/categories.php`);
    const data = await r.json();
    res.json({ categories: data.categories || [] });
  } catch {
    res.status(500).json({ error: 'Could not fetch categories.' });
  }
});

// ─── ROUTE: Favorites ─────────────────────────────────────────────────────────
let favorites = [];

app.get('/api/favorites', (req, res) => res.json({ favorites }));

app.post('/api/favorites', (req, res) => {
  const recipe = req.body;
  if (!recipe?.id) return res.status(400).json({ error: 'Recipe required' });
  if (favorites.find(f => f.id === recipe.id))
    return res.status(409).json({ error: 'Already in favorites' });
  favorites.push(recipe);
  res.json({ success: true });
});

app.delete('/api/favorites/:id', (req, res) => {
  favorites = favorites.filter(f => String(f.id) !== req.params.id);
  res.json({ success: true });
});

// ─── ROUTE: Custom recipes ────────────────────────────────────────────────────
let customRecipes = [];

app.get('/api/custom-recipes', (req, res) => res.json({ recipes: customRecipes }));

app.post('/api/custom-recipes', (req, res) => {
  const recipe = req.body;
  if (!recipe?.title) return res.status(400).json({ error: 'Title is required' });
  const newRecipe = {
    ...recipe,
    id: `custom-${Date.now()}`,
    isCustom: true,
    image: null,
    score: 100,
    usedIngredientCount: 0,
    missedIngredientCount: 0,
    createdAt: new Date().toISOString(),
  };
  customRecipes.unshift(newRecipe);
  res.json({ success: true, recipe: newRecipe });
});

app.delete('/api/custom-recipes/:id', (req, res) => {
  customRecipes = customRecipes.filter(r => r.id !== req.params.id);
  res.json({ success: true });
});

// ─── Catch-all → serve frontend ───────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n🍽️  MysteryMeal server running at http://localhost:${PORT}`);
  console.log(`✅  Using TheMealDB — no API key needed!\n`);
});